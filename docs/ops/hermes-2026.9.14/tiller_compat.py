"""Tiller compatibility: replay, tool evidence, clarification and receipts."""
import asyncio, itertools, json, logging, math, re, threading, time, uuid
from collections import deque
from typing import Any, Dict, List, Optional
from aiohttp import web
from gateway.platforms.api_server import _openai_error, redact_sensitive_text, SendResult
logger = logging.getLogger(__name__)
MAX_NORMALIZED_TEXT_LENGTH = 65_536  # 64 KB cap for normalized content parts
MAX_CONTENT_LIST_SIZE = 1_000  # Max items when content is an array
RESPONSES_AUTO_TRUNCATION_HISTORY_LIMIT = 100
_COMPRESSED_SUMMARY_METADATA_KEY = "_compressed_summary"
RUN_TOOL_ARGUMENTS_PREVIEW_LIMIT = 4_096
RUN_TOOL_RESULT_PREVIEW_LIMIT = 8_192
RUN_TOOL_LABEL_PREVIEW_LIMIT = 512
RUN_TRANSCRIPT_TEXT_BUDGET = 64 * 1_024
RUN_TRANSCRIPT_JSON_LIMIT = 512 * 1_024
RUN_TRANSCRIPT_MAX_MESSAGES = 256
RUN_TRANSCRIPT_MAX_TOOL_CALLS = 128
RUN_EVENT_JOURNAL_MAX_EVENTS = 4_096
RUN_EVENT_JOURNAL_MAX_BYTES = 8 * 1_024 * 1_024
RUN_EVENT_MAX_BYTES = 1 * 1_024 * 1_024
RUN_EVENT_SUBSCRIBER_MAX_PENDING = 1_024
RUN_COMPLETED_OUTPUT_LIMIT = 256 * 1_024
_RUN_EVENT_REPLAY_REQUIRED = object()


def _run_event_serialized_size(event: Dict[str, Any]) -> int:
    """Return a conservative in-journal byte estimate for one run event."""
    return len(
        json.dumps(
            event,
            ensure_ascii=False,
            default=str,
            allow_nan=False,
        ).encode(
            "utf-8", errors="replace"
        )
    ) + 64

def _run_event_replace_nonfinite(value: Any) -> Any:
    """Recursively replace non-JSON finite floats with ``null`` values."""
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {
            key: _run_event_replace_nonfinite(item)
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_run_event_replace_nonfinite(item) for item in value]
    return value

def _bounded_run_event(
    item: Dict[str, Any],
    *,
    event_id: str,
    byte_limit: int,
) -> tuple[Dict[str, Any], int]:
    """JSON-normalize and hard-bound one event before journal/fanout.

    Normal run producers already cap their high-volume fields.  This final
    boundary also covers legacy progress callbacks and future event types:
    common text fields are truncated explicitly, then an oversized structured
    payload falls back to a small metadata-only event.  Subscribers and replay
    receive the exact same normalized object.
    """
    try:
        prepared = dict(item)
        if str(prepared.get("event", "")).startswith("reasoning."):
            prepared.setdefault("reasoning", prepared.get("text", ""))
        serialized = json.dumps(
            _run_event_replace_nonfinite(prepared),
            ensure_ascii=False,
            default=str,
            allow_nan=False,
        )
        # ``ensure_ascii=False`` preserves compact UTF-8 on the wire, but a
        # Python string can still contain an unpaired surrogate from a tool.
        # Replace such invalid code points at this single egress boundary so
        # later SSE encoding cannot fail after the event was journaled.
        event = json.loads(
            serialized.encode("utf-8", errors="replace").decode("utf-8")
        )
    except Exception:
        event = {"event": "stream.event_truncated", "payload_truncated": True}
    event["event_id"] = event_id

    field_limits = {
        "delta": MAX_NORMALIZED_TEXT_LENGTH,
        "output": RUN_COMPLETED_OUTPUT_LIMIT,
        "text": MAX_NORMALIZED_TEXT_LENGTH,
        "reasoning": MAX_NORMALIZED_TEXT_LENGTH,
        "summary": MAX_NORMALIZED_TEXT_LENGTH,
        "output_tail": MAX_NORMALIZED_TEXT_LENGTH,
        "goal": 16 * 1_024,
        "preview": 16 * 1_024,
        "error": MAX_NORMALIZED_TEXT_LENGTH,
        "error_message": MAX_NORMALIZED_TEXT_LENGTH,
        "command": MAX_NORMALIZED_TEXT_LENGTH,
        "description": 16 * 1_024,
        "arguments": MAX_NORMALIZED_TEXT_LENGTH,
        "result": MAX_NORMALIZED_TEXT_LENGTH,
    }
    for field, limit in field_limits.items():
        value = event.get(field)
        if not isinstance(value, str) or len(value) <= limit:
            continue
        event[field] = value[: max(0, limit - 1)] + "…"
        event[f"{field}_truncated"] = True

    size = _run_event_serialized_size(event)
    if size <= byte_limit:
        return event, size

    # Keep stable correlation metadata when a nested/unknown value dominates
    # the payload.  String values in this shell are independently bounded so
    # an untrusted tool name/ID cannot defeat the stream-level limit.
    shell: Dict[str, Any] = {}
    for field in (
        "event",
        "run_id",
        "timestamp",
        "tool",
        "call_id",
        "tool_call_id",
        "approval_id",
        "choice",
        "resolved",
        "duration",
        "duration_ms",
        "error",
    ):
        value = event.get(field)
        if value is None or isinstance(value, (bool, int, float)):
            if field in event:
                shell[field] = value
        elif isinstance(value, str):
            shell[field] = value[:RUN_TOOL_LABEL_PREVIEW_LIMIT]
    shell["event_id"] = event_id
    shell["payload_truncated"] = True
    size = _run_event_serialized_size(shell)
    if size <= byte_limit:
        return shell, size

    # Constructor validation guarantees this smallest valid replay record fits.
    minimal = {
        "event": "stream.event_truncated",
        "event_id": event_id,
        "payload_truncated": True,
    }
    return minimal, _run_event_serialized_size(minimal)

class _RunEventStream:
    """Replayable, per-run broadcast state for the native runs SSE API.

    Events are stamped once when published, retained in a bounded journal,
    and fanned out to a private queue for every connected subscriber.  A
    subscriber therefore cannot consume another subscriber's events, and a
    disconnect cannot destroy the journal needed by ``Last-Event-ID`` replay.
    All methods run on the owning asyncio loop; worker threads schedule calls
    through ``loop.call_soon_threadsafe`` before touching this object.
    """

    def __init__(
        self,
        run_id: str,
        *,
        journal_limit: int = RUN_EVENT_JOURNAL_MAX_EVENTS,
        journal_byte_limit: int = RUN_EVENT_JOURNAL_MAX_BYTES,
        subscriber_pending_limit: int = RUN_EVENT_SUBSCRIBER_MAX_PENDING,
    ):
        self._run_id = run_id
        self._journal_limit = max(1, int(journal_limit))
        self._journal_byte_limit = int(journal_byte_limit)
        minimum_record_size = _run_event_serialized_size({
            "event": "stream.event_truncated",
            "event_id": f"{run_id}:9223372036854775807",
            "payload_truncated": True,
        })
        if self._journal_byte_limit < minimum_record_size:
            raise ValueError(
                "journal_byte_limit is too small for a replayable event record"
            )
        self._subscriber_pending_limit = max(1, int(subscriber_pending_limit))
        self._journal = deque()
        self._journal_bytes = 0
        self._subscribers: set[asyncio.Queue] = set()
        self._sequence = 0
        self._closed = False
        self._terminal_at: Optional[float] = None

    @property
    def latest_sequence(self) -> int:
        return self._sequence

    @property
    def earliest_sequence(self) -> int:
        if self._journal:
            return self._journal[0][0]
        return self._sequence + 1

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def terminal_at(self) -> Optional[float]:
        return self._terminal_at

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    @property
    def journal_bytes(self) -> int:
        return self._journal_bytes

    def parse_last_event_id(self, raw_event_id: str) -> int:
        """Return a validated replay cursor for this run.

        The empty value means "from the oldest retained event".  A foreign,
        malformed, future, or evicted cursor is rejected instead of silently
        replaying the wrong suffix.
        """
        value = str(raw_event_id or "").strip()
        if not value:
            if self.earliest_sequence > 1:
                raise LookupError("complete run replay is no longer retained")
            return self.earliest_sequence - 1
        prefix = f"{self._run_id}:"
        if not value.startswith(prefix):
            raise ValueError("Last-Event-ID does not belong to this run")
        suffix = value[len(prefix):]
        if not suffix.isdigit() or int(suffix) < 1:
            raise ValueError("Last-Event-ID is malformed")
        sequence = int(suffix)
        if sequence > self.latest_sequence:
            raise OverflowError("Last-Event-ID is newer than this run")
        if sequence < self.earliest_sequence - 1:
            raise LookupError("Last-Event-ID is no longer retained")
        return sequence

    def put_nowait(self, item: Any) -> None:
        """Publish one event, or close the stream when *item* is ``None``."""
        if self._closed:
            return
        if item is None:
            self._closed = True
            self._terminal_at = time.time()
            for subscriber in tuple(self._subscribers):
                try:
                    subscriber.put_nowait(None)
                except asyncio.QueueFull:
                    self._disconnect_slow_subscriber(subscriber)
            return
        if not isinstance(item, dict):
            return

        next_sequence = self._sequence + 1
        event, event_size = _bounded_run_event(
            item,
            event_id=f"{self._run_id}:{next_sequence}",
            byte_limit=min(RUN_EVENT_MAX_BYTES, self._journal_byte_limit),
        )
        self._sequence = next_sequence
        self._journal.append((self._sequence, event, event_size))
        self._journal_bytes += event_size
        while self._journal and (
            len(self._journal) > self._journal_limit
            or self._journal_bytes > self._journal_byte_limit
        ):
            _, _, removed_size = self._journal.popleft()
            self._journal_bytes -= removed_size
        for subscriber in tuple(self._subscribers):
            # Keep one queue slot reserved for the terminal/reconnect marker.
            # A non-reading client is detached and can resume from its last
            # delivered SSE ID instead of growing process memory without bound.
            if subscriber.qsize() >= subscriber.maxsize - 1:
                self._disconnect_slow_subscriber(subscriber)
                continue
            subscriber.put_nowait(event)

    def _disconnect_slow_subscriber(self, subscriber: "asyncio.Queue[Any]") -> None:
        self._subscribers.discard(subscriber)
        try:
            while True:
                subscriber.get_nowait()
        except asyncio.QueueEmpty:
            pass
        subscriber.put_nowait(_RUN_EVENT_REPLAY_REQUIRED)

    def subscribe(self, after_sequence: int) -> "asyncio.Queue[Optional[Dict]]":
        """Atomically register a private subscriber and enqueue its replay."""
        if after_sequence > self.latest_sequence:
            raise OverflowError("replay cursor is newer than this run")
        if after_sequence < self.earliest_sequence - 1:
            raise LookupError("replay cursor is no longer retained")

        replay = [
            event
            for sequence, event, _ in self._journal
            if sequence > after_sequence
        ]
        # Replaying the bounded journal is itself bounded.  Live pending data
        # then uses the tighter subscriber cap and overflows to reconnect.
        subscriber: "asyncio.Queue[Optional[Dict]]" = asyncio.Queue(
            maxsize=max(self._subscriber_pending_limit, len(replay)) + 1
        )
        if not self._closed:
            self._subscribers.add(subscriber)
        for event in replay:
            subscriber.put_nowait(event)
        if self._closed:
            subscriber.put_nowait(None)
        return subscriber

    def unsubscribe(self, subscriber: "asyncio.Queue[Optional[Dict]]") -> None:
        self._subscribers.discard(subscriber)

    def journal_after(self, after_sequence: int = 0) -> List[Dict[str, Any]]:
        """Return retained events after *after_sequence* for diagnostics/tests."""
        return [
            event
            for sequence, event, _ in self._journal
            if sequence > after_sequence
        ]

def _sse_frame(
    data: Any,
    *,
    event: str = None,
    event_id: str = None,
    ensure_ascii: bool = True,
) -> bytes:
    """Encode one SSE frame: optional ``event:`` line, then ``data: <json>\n\n``.

    The single source of truth for SSE frame serialization across every
    streaming writer in this module — ``_write_sse_chat_completion`` (the
    five call sites it was first extracted from), ``_write_sse_responses``'s
    inner ``_write_event`` closure, and the ``/v1/runs`` event stream.  All
    three used the identical ``json.dumps(data)`` / ``json.dumps(...,
    ensure_ascii=False)`` + ``"\\ndata: ...\\n\\n"`` shape; routing them all
    through here keeps the on-the-wire format in exactly one place.

    ``ensure_ascii`` defaults to ``True``, byte-identical to a bare
    ``json.dumps(data)``.  Callers that must preserve raw non-ASCII bytes on
    the wire (the Responses-API writer historically used
    ``ensure_ascii=False``) pass ``ensure_ascii=False`` explicitly — the
    option exists so every writer shares one helper without changing any
    existing byte stream.
    """
    prefix = f"event: {event}\n" if event else ""
    if event_id is not None:
        # SSE field values are line-oriented.  Run IDs are generated locally,
        # but keep the shared encoder safe if another caller supplies one.
        safe_event_id = str(event_id).replace("\r", "").replace("\n", "")
        prefix += f"id: {safe_event_id}\n"
    return f"{prefix}data: {json.dumps(data, ensure_ascii=ensure_ascii)}\n\n".encode()

def _run_event_text_preview(value: Any, *, limit: int) -> tuple[str, bool]:
    """Return a redacted, JSON-friendly and size-bounded run-event preview.

    Tool callback values are not guaranteed to be strings or even directly
    JSON serializable.  Serialize structured values consistently, force secret
    redaction at the API boundary, then cap the resulting text so one tool
    invocation cannot make the SSE stream grow without bound.
    """
    if value is None:
        raw = ""
    elif isinstance(value, str):
        raw = value
    else:
        try:
            raw = json.dumps(value, ensure_ascii=False, default=str, sort_keys=True)
        except Exception:
            raw = str(value)
    try:
        redacted = redact_sensitive_text(
            raw, force=True, redact_url_credentials=True
        )
    except Exception:
        # This is an API egress seam: fail closed rather than falling back to
        # the unredacted value if an unexpected redactor regression occurs.
        redacted = "[preview unavailable]"
    if len(redacted) <= limit:
        return redacted, False
    return redacted[: max(0, limit - 1)] + "…", True

def _run_tool_result_is_error(value: Any) -> bool:
    """Best-effort fallback when the progress callback has no error flag."""
    if isinstance(value, dict):
        if (
            value.get("is_error") is True
            or value.get("ok") is False
            or value.get("success") is False
        ):
            return True
        status = str(value.get("status", "")).strip().lower()
        if status in {"error", "failed", "failure"}:
            return True
        if value.get("error") not in (None, "", False):
            return True
        return False
    if not isinstance(value, str):
        return False
    text = value.lstrip().lower()
    return text.startswith(("error:", "error ", "failed:", "exception:", "traceback ("))

async def _handle_run_events(self, request: "web.Request") -> "web.StreamResponse":
    """GET /v1/runs/{run_id}/events — replayable lifecycle-event SSE."""
    auth_err = self._check_auth(request)
    if auth_err:
        return auth_err

    run_id = request.match_info["run_id"]
    if not self._request_owns_run(request, run_id):
        return web.json_response(_openai_error("Run not found"), status=404)

    # Allow subscribing slightly before the run is registered (race condition window)
    for _ in range(20):
        if run_id in self._run_streams:
            break
        await asyncio.sleep(0.05)
    else:
        return web.json_response(_openai_error(f"Run not found: {run_id}", code="run_not_found"), status=404)

    stream = self._run_streams[run_id]
    try:
        replay_cursor = stream.parse_last_event_id(
            request.headers.get("Last-Event-ID", "")
        )
    except ValueError as exc:
        return web.json_response(
            _openai_error(str(exc), code="invalid_last_event_id"),
            status=400,
        )
    except OverflowError as exc:
        return web.json_response(
            _openai_error(str(exc), code="last_event_id_ahead"),
            status=409,
        )
    except LookupError as exc:
        earliest_sequence = stream.earliest_sequence
        latest_sequence = stream.latest_sequence
        resume_from_event_id = (
            f"{run_id}:{earliest_sequence - 1}"
        )
        error_payload = _openai_error(
            str(exc), code="run_event_replay_unavailable"
        )
        error_payload["error"].update({
            "replay_gap": True,
            "resume_from_event_id": resume_from_event_id,
            "earliest_event_id": f"{run_id}:{earliest_sequence}",
            "latest_event_id": f"{run_id}:{latest_sequence}",
        })
        return web.json_response(
            error_payload,
            status=409,
            headers={
                "X-Hermes-Resume-From-Event-ID": resume_from_event_id,
            },
        )

    # subscribe() is synchronous and loop-owned: registration plus the
    # journal snapshot is atomic with respect to event publication.
    subscriber = stream.subscribe(replay_cursor)
    self._run_stream_subscribers.add(run_id)

    response = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )
    try:
        await response.prepare(request)
        last_delivered_event_id = request.headers.get("Last-Event-ID") or None
        while True:
            try:
                event = await asyncio.wait_for(subscriber.get(), timeout=30.0)
            except asyncio.TimeoutError:
                await response.write(b": keepalive\n\n")
                continue
            if event is _RUN_EVENT_REPLAY_REQUIRED:
                # This consumer fell behind its bounded private queue.
                # Distinguish it from true run termination so clients do
                # not paint a live run complete; reconnect from the last
                # successfully applied journal ID.
                replay_signal = {
                    "event": "stream.replay_required",
                    "run_id": run_id,
                    "timestamp": time.time(),
                    "after_event_id": last_delivered_event_id,
                }
                await response.write(
                    b"retry: 1000\n"
                    + _sse_frame(
                        replay_signal,
                        event="stream.replay_required",
                        ensure_ascii=False,
                    )
                )
                break
            if event is None:
                # Run finished — send final SSE comment and close
                await response.write(b": stream closed\n\n")
                break
            payload = _sse_frame(
                event,
                event_id=event.get("event_id"),
                ensure_ascii=False,
            )
            await response.write(payload)
            last_delivered_event_id = event.get("event_id")
    except Exception as exc:
        logger.debug("[api_server] SSE stream error for run %s: %s", run_id, exc)
    finally:
        stream.unsubscribe(subscriber)
        if stream.subscriber_count == 0:
            self._run_stream_subscribers.discard(run_id)

    return response

async def _handle_run_clarify(self, request: "web.Request") -> "web.Response":
    """POST /v1/runs/{run_id}/clarify — resolve a pending run clarify."""
    auth_err = self._check_auth(request)
    if auth_err:
        return auth_err

    run_id = request.match_info["run_id"]
    if not self._request_owns_run(request, run_id):
        return web.json_response(_openai_error("Run not found"), status=404)
    status = self._run_statuses.get(run_id)
    if status is None:
        return web.json_response(
            _openai_error(f"Run not found: {run_id}", code="run_not_found"),
            status=404,
        )

    try:
        body = await request.json()
    except Exception:
        return web.json_response(_openai_error("Invalid JSON"), status=400)

    response_text = str(body.get("response", "")).strip()
    if not response_text:
        return web.json_response(
            _openai_error(
                "Invalid clarify response; expected non-empty 'response' string",
                code="invalid_clarify_response",
            ),
            status=400,
        )

    clarify_id = str(body.get("clarify_id") or "").strip()
    if not clarify_id:
        return web.json_response(
            _openai_error(
                "clarify_id is required",
                code="clarify_id_required",
                param="clarify_id",
            ),
            status=400,
        )

    approval_session_key = self._run_approval_sessions.get(run_id)
    if not approval_session_key:
        return web.json_response(
            _openai_error(
                f"Run has no active clarify session: {run_id}",
                code="clarify_not_active",
            ),
            status=409,
        )

    stream = self._run_streams.get(run_id)
    try:
        from tools.clarify_gateway import resolve_gateway_clarify

        resolved = resolve_gateway_clarify(
            clarify_id, response_text, session_key=approval_session_key
        )
    except Exception as exc:
        logger.exception("[api_server] clarify resolution failed for run %s", run_id)
        return web.json_response(_openai_error(str(exc)), status=500)

    if not resolved:
        return web.json_response(
            _openai_error(
                f"Clarify not found for run {run_id}: {clarify_id}",
                code="clarify_not_found",
            ),
            status=409,
        )

    # Emit "clarify.responded" SSE event
    if stream is not None:
        try:
            stream.put_nowait({
                "event": "clarify.responded",
                "run_id": run_id,
                "timestamp": time.time(),
                "clarify_id": clarify_id,
                "response": response_text,
                "resolved": True,
            })
        except Exception:
            pass

    self._set_run_status(
        run_id,
        "running",
        last_event="clarify.responded",
    )
    return web.json_response({
        "object": "hermes.run.clarify_response",
        "run_id": run_id,
        "clarify_id": clarify_id,
        "response": response_text,
        "resolved": True,
    })

async def _handle_deliveries(self, request):
    auth_err = self._check_auth(request)
    if auth_err is not None:
        return auth_err
    try:
        after = int(request.query.get('after', '0'))
        if after < 0 or after > 9223372036854775807:
            raise ValueError()
    except (TypeError, ValueError):
        return web.json_response(_openai_error('Invalid delivery cursor'), status=400)
    db = await self._ensure_session_db_async()
    if db is None:
        return web.json_response(_openai_error('Session database unavailable'), status=503)
    def read():
        import sqlite3
        from pathlib import Path
        connection = sqlite3.connect(Path(db.db_path).resolve().as_uri()+'?mode=ro', uri=True, timeout=5)
        connection.row_factory = sqlite3.Row
        try:
            rows = connection.execute("SELECT m.id, m.session_id, m.content FROM messages m JOIN sessions s ON s.id=m.session_id WHERE m.id>? AND m.finish_reason='tiller_delivery' AND s.source IN ('api_server','tiller') ORDER BY m.id LIMIT 50", (after,)).fetchall()
            return [dict(row) for row in rows]
        finally:
            connection.close()
    return web.json_response({'data': await asyncio.to_thread(read)})

async def _tiller_background_loop(self):
    from gateway.tiller_background import tick
    from hermes_constants import get_hermes_home
    from tools.process_registry import process_registry, _redact_process_result
    while self._runner is not None:
        try:
            db = await self._ensure_session_db_async()
            if db is not None:
                await asyncio.to_thread(tick, get_hermes_home(), process_registry, db, _redact_process_result)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning("Background receipt retry pending")
        await asyncio.sleep(5)

async def send(
    self,
    chat_id: str,
    content: str,
    reply_to: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> SendResult:
    # Durable delivery, not an HTTP push: the transcript and replay API
    # expose the saved result even when no Tiller client is connected.
    if not isinstance(chat_id, str) or not re.fullmatch(r'[A-Za-z0-9_.-]{1,128}', chat_id) or '..' in chat_id:
        return SendResult(success=False, error='Invalid API conversation ID')
    if not isinstance(content, str) or not content.strip() or len(content) > 200000:
        return SendResult(success=False, error='Invalid API delivery content')
    db = await self._ensure_session_db_async()
    if db is None:
        return SendResult(success=False, error='Session database unavailable')
    def persist():
        resolved = db.resolve_resume_session_id(chat_id)
        session = db.get_session(resolved)
        if not session or session.get('source') not in {'api_server', 'tiller'}:
            return None
        return db.append_message(resolved, 'assistant', content='[Scheduled update]\n'+content, finish_reason='tiller_delivery')
    try:
        message_id = await asyncio.to_thread(persist)
    except Exception:
        logger.exception('API delivery persistence failed')
        return SendResult(success=False, error='API delivery could not be saved')
    if message_id is None:
        return SendResult(success=False, error='API conversation not found')
    return SendResult(success=True, message_id=str(message_id))

def tool_callbacks(self, run, loop):
    run_id = run.run_id
    _put_event_if_active = run.put_event
    event_cb = self._make_run_event_callback(run_id, loop)
    tool_callback_state = threading.local()
    tool_state_lock = threading.Lock()
    tool_started_at: Dict[str, float] = {}
    fallback_tool_ids: Dict[str, List[str]] = {}
    fallback_tool_counter = itertools.count(1)

    def _emit_tool_event(event: Dict[str, Any]) -> None:
        self._set_run_status(
            run_id,
            self._run_statuses.get(run_id, {}).get("status", "running"),
            last_event=event.get("event"),
        )
        try:
            loop.call_soon_threadsafe(_put_event_if_active, event)
        except Exception:
            pass

    def _tool_progress_cb(
        event_type: str,
        tool_name: str = None,
        preview: str = None,
        args=None,
        **kwargs,
    ) -> None:
        if event_type == "tool.started":
            tool_callback_state.started = (tool_name, preview)
            return
        if event_type in {"tool.completed", "tool.failed"}:
            tool_callback_state.completed = (
                tool_name,
                kwargs.get("duration"),
                (
                    kwargs.get("is_error")
                    if isinstance(kwargs.get("is_error"), bool)
                    else event_type == "tool.failed"
                ),
            )
            return
        if event_type in {"reasoning.available", "reasoning.completed"}:
            safe_reasoning, _ = _run_event_text_preview(
                preview, limit=16 * 1_024
            )
            if event_type == "reasoning.available":
                event_cb(event_type, tool_name, safe_reasoning, args, **kwargs)
            else:
                _emit_tool_event({
                    "event": event_type,
                    "run_id": run_id,
                    "timestamp": time.time(),
                    "text": safe_reasoning,
                    "reasoning": safe_reasoning,
                })
            return
        event_cb(event_type, tool_name, preview, args, **kwargs)

    def _tool_start_cb(tool_call_id, function_name, function_args) -> None:
        fallback_key = str(function_name or "")
        call_id = str(tool_call_id or "")
        with tool_state_lock:
            if not call_id:
                call_id = f"call_{run_id[4:12]}_{next(fallback_tool_counter)}"
                # Tool starts and projected completions retain model-call
                # order, including concurrent execution.  A per-name FIFO
                # therefore survives the worker -> coordinator thread hop.
                fallback_tool_ids.setdefault(fallback_key, []).append(call_id)
            tool_started_at[call_id] = time.monotonic()

        progress = getattr(tool_callback_state, "started", None)
        preview = None
        if progress is not None:
            del tool_callback_state.started
            if progress[0] == function_name:
                preview = progress[1]
        safe_preview, _ = _run_event_text_preview(
            preview, limit=RUN_TOOL_LABEL_PREVIEW_LIMIT
        )
        safe_call_id, _ = _run_event_text_preview(
            call_id, limit=RUN_TOOL_LABEL_PREVIEW_LIMIT
        )
        safe_tool_name, _ = _run_event_text_preview(
            function_name, limit=RUN_TOOL_LABEL_PREVIEW_LIMIT
        )
        safe_arguments, arguments_truncated = _run_event_text_preview(
            function_args or {}, limit=RUN_TOOL_ARGUMENTS_PREVIEW_LIMIT
        )
        _emit_tool_event({
            "event": "tool.started",
            "run_id": run_id,
            "timestamp": time.time(),
            "tool": safe_tool_name,
            "call_id": safe_call_id,
            "tool_call_id": safe_call_id,
            "preview": safe_preview or None,
            "arguments": safe_arguments,
            "arguments_truncated": arguments_truncated,
        })

    def _tool_complete_cb(
        tool_call_id,
        function_name,
        function_args,
        function_result,
    ) -> None:
        fallback_key = str(function_name or "")
        call_id = str(tool_call_id or "")
        with tool_state_lock:
            if not call_id:
                pending_ids = fallback_tool_ids.get(fallback_key) or []
                if pending_ids:
                    call_id = pending_ids.pop(0)
                    if not pending_ids:
                        fallback_tool_ids.pop(fallback_key, None)
                else:
                    call_id = f"call_{run_id[4:12]}_{next(fallback_tool_counter)}"
            started_at = tool_started_at.pop(call_id, None)

        progress = getattr(tool_callback_state, "completed", None)
        progress_duration = None
        progress_is_error = None
        if progress is not None:
            del tool_callback_state.completed
            if progress[0] == function_name:
                progress_duration = progress[1]
                progress_is_error = progress[2]

        if isinstance(progress_duration, (int, float)) and progress_duration >= 0:
            duration = float(progress_duration)
        elif started_at is not None:
            duration = max(0.0, time.monotonic() - started_at)
        else:
            duration = 0.0
        is_error = (
            progress_is_error
            if isinstance(progress_is_error, bool)
            else _run_tool_result_is_error(function_result)
        )
        safe_result, result_truncated = _run_event_text_preview(
            function_result, limit=RUN_TOOL_RESULT_PREVIEW_LIMIT
        )
        safe_call_id, _ = _run_event_text_preview(
            call_id, limit=RUN_TOOL_LABEL_PREVIEW_LIMIT
        )
        safe_tool_name, _ = _run_event_text_preview(
            function_name, limit=RUN_TOOL_LABEL_PREVIEW_LIMIT
        )
        _emit_tool_event({
            "event": "tool.failed" if is_error else "tool.completed",
            "run_id": run_id,
            "timestamp": time.time(),
            "tool": safe_tool_name,
            "call_id": safe_call_id,
            "tool_call_id": safe_call_id,
            "result": safe_result,
            "duration": round(duration, 3),
            "duration_ms": int(round(duration * 1_000)),
            "error": is_error,
            "error_message": safe_result if is_error else None,
            "result_truncated": result_truncated,
        })


    return dict(tool_progress_callback=_tool_progress_cb, tool_start_callback=_tool_start_cb, tool_complete_callback=_tool_complete_cb)

def bind_clarify(self, run, agent, loop):
    run_id = run.run_id
    approval_session_key = run.approval_session_key
    _put_event_if_active = run.put_event
    def _clarify_callback_sync(
        question: str,
        choices,
        multi_select: bool = False,
    ) -> str:
        from tools import clarify_gateway as _clarify_mod

        clarify_id = uuid.uuid4().hex[:10]
        _clarify_mod.register(
            clarify_id=clarify_id,
            session_key=approval_session_key,
            question=question,
            choices=list(choices) if choices else None,
            multi_select=bool(multi_select),
        )

        event = {
            "event": "clarify.request",
            "run_id": run_id,
            "timestamp": time.time(),
            "clarify_id": clarify_id,
            "question": question,
            "choices": list(choices) if choices else None,
            "multi_select": bool(multi_select),
        }
        self._set_run_status(
            run_id,
            "waiting_for_clarify",
            last_event="clarify.request",
        )
        try:
            loop.call_soon_threadsafe(_put_event_if_active, event)
        except Exception:
            pass

        # Stop may race with registration on this worker thread.
        # Clearing after registration covers stop-before-register;
        # the stop handler covers stop-after-register.
        if run_id in self._stopping_run_ids:
            _clarify_mod.clear_session(approval_session_key)
            return "[run stopped]"
        timeout = _clarify_mod.get_clarify_timeout()
        response = _clarify_mod.wait_for_response(
            clarify_id, timeout=float(timeout)
        )
        if response is None or response == "":
            return f"[user did not respond within {int(timeout / 60)}m]"
        return response
    agent.clarify_callback = _clarify_callback_sync
