"""Vendor-agnostic realtime voice bridge.

Why this exists
---------------
Tiller's voice client speaks WebRTC to OpenAI: it POSTs an SDP offer and then
drives an `oai-events` data channel. Gemini Live and DashScope Qwen-Omni have no
WebRTC endpoint at all -- they are raw WebSocket + PCM. Adding them naively would
mean a new transport, protocol and audio pipeline per vendor, per client (web,
Android, iOS): six implementations that drift.

Instead this bridge exposes ONE endpoint speaking the *OpenAI Realtime event
vocabulary* over a plain WebSocket, and translates to whichever vendor serves the
requested model. A client implements a single WebSocket transport + PCM and gains
every lane; new vendors are a server-side adapter.

    client ──WS(JSON + b64 PCM16──► bridge ──► gemini / dashscope
                  16k in, 24k out)                 (WSS + PCM)

Tool calling is bridged by running the loop THROUGH the client, exactly as OpenAI
does it: the vendor's tool request arrives as a `response.output_item.done` item of
type `function_call`, the client answers with a `conversation.item.create` whose
item is a `function_call_output`, and that goes back upstream as the vendor's
tool-result frame. The client therefore runs the same tool loop it already runs for
OpenAI. Tools are declared at session setup, taken from the client's `session.update`.

Run: python3 realtime-bridge.py   (env: REALTIME_AUTH_FILE, REALTIME_BRIDGE_PORT)
"""
import asyncio
import base64
import contextlib
import grp
import hmac
import json
import logging
import os
import ssl
import time
from pathlib import Path

import websockets

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("bridge")

PORT = int(os.environ.get("REALTIME_BRIDGE_PORT", "9095"))
# A second listener for the sealed private helm. That helm runs with its own
# network namespace and a chroot, so it has no route to this loopback at all;
# it reaches the bridge through a socket bind-mounted into its namespace, the
# same way it reaches its model broker. Leave unset for TCP only.
UNIX_PATH = os.environ.get("REALTIME_BRIDGE_UNIX", "")
UNIX_GROUP = os.environ.get("REALTIME_BRIDGE_UNIX_GROUP", "tiller-gf")
# Per-frame upstream tracing; off in production (it logs every audio delta event).
DEBUG = os.environ.get("REALTIME_BRIDGE_DEBUG") == "1"
AUTH_FILE = os.environ.get("REALTIME_AUTH_FILE", "/etc/tiller-realtime/auth.token")
CTX = ssl.create_default_context()

GEMINI_HOST = "generativelanguage.googleapis.com"
GEMINI_WS = ("wss://%s/ws/google.ai.generativelanguage.v1beta."
             "GenerativeService.BidiGenerateContent?key=" % GEMINI_HOST)
DASHSCOPE_WS = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model="
ELEVEN_WS = "wss://api.elevenlabs.io/v1/convai/conversation?agent_id="
# The conversational agent the ElevenLabs lane uses. Agents are account-level
# resources, so it must exist before the lane works; create one with
# POST /v1/convai/agents/create (see docs/ops/REALTIME-BRIDGE-2026-09-23.md).
ELEVEN_AGENT = os.environ.get("REALTIME_ELEVEN_AGENT", "agent_3901m3779963ft2ver5528ej3973")

# Output sample rate PER VENDOR. Clients resample for their own audio device
# anyway (WebAudio, AudioTrack, AVAudioEngine all do), so the bridge reports the
# truth instead of pretending everything is 24 kHz.
OUTPUT_RATE = {"gemini": 24000, "dashscope": 24000, "elevenlabs": 16000}

# Every id below established a vendor session against our own credentials on
# 2026-09-23 (see docs/ops/REALTIME-BRIDGE-2026-09-23.md). `kind` tells the UI
# what the lane is FOR -- these are not interchangeable:
#   conversation = speech-to-speech assistant
#   translate    = interpreted speech out
#   transcribe   = audio in, text out (no spoken answer)
#   tts          = text in, audio out
# model id the client asks for -> (vendor, upstream model, provider, kind)
ROUTES = {
    # --- Gemini Live (WebRTC-less; WSS raw PCM). Covers Hebrew AND Russian.
    "gemini-3.8-live":              ("gemini", "models/gemini-3.8-live", "gemini", "conversation", None),
    "gemini-3.1-flash-live-preview": ("gemini", "models/gemini-3.1-flash-live-preview", "gemini", "conversation", None),
    "gemini-2.5-flash-native-audio-preview-12-2025":
        ("gemini", "models/gemini-2.5-flash-native-audio-preview-12-2025", "gemini", "conversation", None),
    "gemini-3.5-live-translate-preview":
        ("gemini", "models/gemini-3.5-live-translate-preview", "gemini", "translate", None),
    # --- DashScope Qwen-Omni. CN host only (intl rejects our region-bound keys).
    "qwen3.5-omni-plus-realtime":   ("dashscope", "qwen3.5-omni-plus-realtime", "dashscope", "conversation", 'Tina'),
    "qwen3.5-omni-flash-realtime":  ("dashscope", "qwen3.5-omni-flash-realtime", "dashscope", "conversation", 'Tina'),
    "qwen3.8-omni-flash-realtime":  ("dashscope", "qwen3.8-omni-flash-realtime", "dashscope", "conversation", 'Tina'),
    "qwen3-omni-flash-realtime":    ("dashscope", "qwen3-omni-flash-realtime", "dashscope", "conversation", 'Cherry'),
    "qwen-omni-turbo-realtime":     ("dashscope", "qwen-omni-turbo-realtime", "dashscope", "conversation", 'Chelsie'),
    "qwen3-s2s-flash-realtime":     ("dashscope", "qwen3-s2s-flash-realtime", "dashscope", "conversation", 'Cherry'),
    "qwen3.5-livetranslate-flash-realtime":
        ("dashscope", "qwen3.5-livetranslate-flash-realtime", "dashscope", "translate", 'Cherry'),
    "qwen3.8-livetranslate-flash-realtime":
        ("dashscope", "qwen3.8-livetranslate-flash-realtime", "dashscope", "translate", 'Cherry'),
    "qwen3-livetranslate-flash-realtime":
        ("dashscope", "qwen3-livetranslate-flash-realtime", "dashscope", "translate", 'Cherry'),
    "qwen3-asr-flash-realtime":     ("dashscope", "qwen3-asr-flash-realtime", "dashscope", "transcribe", None),
    "qwen3-tts-flash-realtime":     ("dashscope", "qwen3-tts-flash-realtime", "dashscope", "tts", 'Cherry'),
    "qwen-audio-3.1-realtime-plus": ("dashscope", "qwen-audio-3.1-realtime-plus", "dashscope", "conversation", None),
    "qwen-audio-3.0-realtime-flash": ("dashscope", "qwen-audio-3.0-realtime-flash", "dashscope", "conversation", None),
    "qwen-audio-3.0-realtime-plus": ("dashscope", "qwen-audio-3.0-realtime-plus", "dashscope", "conversation", None),
    # --- ElevenLabs Agents. 144-key pool; the only other vendor covering Hebrew
    #     AND Russian (via eleven_v3_conversational on the agent).
    "elevenlabs-agent":             ("elevenlabs", "elevenlabs-agent", "elevenlabs", "conversation", None),
}


def auth_token():
    return Path(AUTH_FILE).read_text().strip()


def permitted(headers):
    token = auth_token()
    return bool(token) and hmac.compare_digest(
        (headers or {}).get("authorization", ""), "Bearer " + token)


KEY_ATTEMPTS = 3


def rejected_key(exc):
    """A vendor refusing the credential at the WebSocket handshake (401/403)."""
    response = getattr(exc, "response", None)
    status = getattr(response, "status_code", None) or getattr(exc, "status_code", None)
    return status in (401, 403)


async def vendor_key(provider):
    """One credential per connection, from the proxy. Re-read per connection so a
    rotated/dry key is not pinned for the process lifetime."""
    import httpx
    admin = Path("/root/.config/keyfarm/admin.token").read_text().strip()
    async with httpx.AsyncClient(timeout=10, follow_redirects=False) as c:
        r = await c.get("http://127.0.0.1:9090/admin/key/%s" % provider,
                        headers={"X-Admin-Token": admin})
        r.raise_for_status()
        return r.json()["key"]


def _tool_response(output):
    """The client returns a tool result as text or JSON; Gemini wants an object."""
    if isinstance(output, (dict, list)):
        return output if isinstance(output, dict) else {"result": output}
    if isinstance(output, str):
        try:
            parsed = json.loads(output)
            return parsed if isinstance(parsed, dict) else {"result": parsed}
        except Exception:
            return {"result": output}
    return {"result": str(output)}


# Keywords Gemini's OpenAPI subset rejects outright. It answers 1007 and drops
# the session, so a client's schema has to be reduced before it is declared --
# `additionalProperties` alone was enough to lose the whole lane.
_GEMINI_UNSUPPORTED = frozenset({
    "additionalProperties", "$schema", "$id", "$ref", "definitions", "strict",
    "examples", "const", "not", "oneOf", "allOf", "exclusiveMinimum",
    "exclusiveMaximum", "uniqueItems", "propertyNames", "patternProperties",
    "dependencies", "if", "then", "else", "unevaluatedProperties", "prefixItems",
})


def gemini_schema(value):
    """Reduce a JSON Schema to the subset Gemini accepts, at every depth."""
    if isinstance(value, dict):
        clean = {k: gemini_schema(v) for k, v in value.items() if k not in _GEMINI_UNSUPPORTED}
        # A schema stripped of its type still has to say what it accepts.
        if not clean.get("type") and "properties" in clean:
            clean["type"] = "object"
        return clean
    if isinstance(value, list):
        return [gemini_schema(item) for item in value]
    return value


def session_request(msg):
    """Read the client's opening frame: (instructions, translate_to, gemini_tools, chat_tools).

    Most clients open with session.update, but a client may open with audio, or
    with nothing at all. Every return value therefore has a usable default --
    reading the tools only on the session.update path once made a missing first
    frame an UnboundLocalError that killed the lane outright.
    """
    if (msg or {}).get("type") != "session.update":
        return "", "", [], []
    sess = msg.get("session") or {}
    gemini_tools, chat_tools = session_tools(sess)
    return (str(sess.get("instructions") or "")[:16000],
            # LiveTranslate takes its target language here; surfaced via the
            # client's session.update so the lane is not hardcoded to English.
            str(((sess.get("translation") or {}).get("language")
                 or sess.get("translate_to") or ""))[:8],
            gemini_tools, chat_tools)


def session_tools(sess):
    """Tools from an OpenAI-shaped session.update, in both dialects we need.

    Clients send the flat realtime shape ({"type":"function","name":...}); some
    send chat-completions' nested one ({"function":{"name":...}}). Accept both.
    Returns (gemini_declarations, chat_style_tools) -- [] when there are none.
    """
    flat = []
    for tool in (sess.get("tools") or []):
        if not isinstance(tool, dict):
            continue
        fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
        name = str(fn.get("name") or "")[:64]
        if not name:
            continue
        params = fn.get("parameters")
        flat.append({"name": name, "description": str(fn.get("description") or "")[:1024],
                     # Neither vendor accepts a declaration whose schema is
                     # absent or is not an object.
                     "parameters": params if isinstance(params, dict) and params.get("type")
                                   else {"type": "object", "properties": {}}})
    # Only the Gemini copy is reduced: DashScope takes the schema as sent.
    return ([dict(decl, parameters=gemini_schema(decl["parameters"])) for decl in flat],
            [{"type": "function", "function": decl} for decl in flat])


class Client:
    """Small helper so adapters only speak vendor protocol, not socket plumbing."""

    def __init__(self, ws):
        self.ws = ws
        self.closed = False
        # Captions are keyed by utterance id. A vendor that supplies none gets a
        # synthetic one: both clients drop a caption event without an `item_id`,
        # so a missing id is not a cosmetic gap -- the transcript never appears.
        self._item_seq = 0

    def next_item(self, prefix):
        self._item_seq += 1
        return "%s-%d" % (prefix, self._item_seq)

    async def emit(self, obj):
        if self.closed:
            return
        try:
            await self.ws.send(json.dumps(obj))
        except Exception:
            self.closed = True

    async def audio(self, b64_24k):
        await self.emit({"type": "response.output_audio.delta", "delta": b64_24k})

    async def transcript(self, text, item_id, final=False):
        """Assistant captions. `.done` carries `transcript`; `.delta` carries `delta`."""
        if not text:
            return
        if final:
            await self.emit({"type": "response.output_audio_transcript.done",
                             "item_id": item_id, "transcript": text})
        else:
            await self.emit({"type": "response.output_audio_transcript.delta",
                             "item_id": item_id, "delta": text})

    async def input_transcript(self, text, item_id, final=False):
        if not text:
            return
        if final:
            await self.emit({"type": "conversation.item.input_audio_transcription.done",
                             "item_id": item_id, "transcript": text})
        else:
            await self.emit({"type": "conversation.item.input_audio_transcription.delta",
                             "item_id": item_id, "delta": text})

    async def speech(self, started):
        await self.emit({"type": "input_audio_buffer.speech_started" if started
                         else "input_audio_buffer.speech_stopped"})

    async def done(self, reason="completed"):
        await self.emit({"type": "response.done", "response": {"status": reason}})

    async def tool_call(self, call_id, name, arguments):
        """The two events OpenAI emits for a tool call, in the same order.

        `response.function_call_arguments.done` is the trigger real clients
        actually key off (Tiller's own web client included), so emitting only
        the newer `response.output_item.done` would leave it unanswered.
        """
        await self.emit({"type": "response.output_item.added", "item": {
            "type": "function_call", "call_id": call_id, "name": name, "arguments": ""}})
        await self.emit({"type": "response.function_call_arguments.done",
                         "call_id": call_id, "name": name, "arguments": arguments})
        await self.emit({"type": "response.output_item.done", "item": {
            "type": "function_call", "call_id": call_id, "name": name, "arguments": arguments}})

    async def error(self, message, code="bridge_error"):
        await self.emit({"type": "error", "error": {"type": code, "message": message}})


async def run_gemini(client, model, instructions, key, voice=None, translate_to='', tools=None):
    url = GEMINI_WS + key
    async with websockets.connect(url, open_timeout=20, ssl=CTX, max_size=2 ** 22) as up:
        setup = {"setup": {
            "model": model,
            "generationConfig": {"responseModalities": ["AUDIO"]},
            "outputAudioTranscription": {}, "inputAudioTranscription": {},
            "realtimeInputConfig": {"automaticActivityDetection": {}},
            **({"systemInstruction": {"parts": [{"text": instructions}]}} if instructions else {}),
            # Gemini declares tools once, at setup -- there is no mid-session
            # update, which is why the handler reads session.update before here.
            **({"tools": [{"functionDeclarations": tools}]} if tools else {}),
        }}
        await up.send(json.dumps(setup))
        first = await asyncio.wait_for(up.recv(), timeout=20)
        if "setupComplete" not in str(first):
            await client.error("Gemini setup rejected: %s" % str(first)[:160])
            return

        # Gemini's functionResponse requires the function NAME, but the clients
        # answer a tool call with only {call_id, output} -- the shape the OpenAI
        # lanes take. Remember the name the vendor declared so the result can be
        # sent back carrying it.
        names = {}

        async def to_vendor():
            async for raw in client.ws:
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                t = msg.get("type")
                if t == "input_audio_buffer.append" and msg.get("audio"):
                    await up.send(json.dumps({"realtimeInput": {"audio": {
                        "data": msg["audio"], "mimeType": "audio/pcm;rate=16000"}}}))
                elif t == "conversation.item.create":
                    item = msg.get("item") or {}
                    if item.get("type") == "function_call_output":
                        await up.send(json.dumps({"toolResponse": {"functionResponses": [{
                            "id": item.get("call_id"),
                            "name": item.get("name") or names.get(item.get("call_id")) or "",
                            "response": _tool_response(item.get("output")),
                        }]}}))
                        continue
                    text = "".join(p.get("text", "") for p in
                                   (item.get("content") or []) if p.get("text"))
                    if text:
                        await up.send(json.dumps({"clientContent": {
                            "turns": [{"role": "user", "parts": [{"text": text}]}], "turnComplete": True}}))
                elif t == "response.cancel":
                    pass  # Gemini barge-in is driven by its own server VAD

        async def from_vendor():
            # Gemini reports transcriptions as a stream of fragments with no ids
            # of its own, so an utterance has to be accumulated here and rolled
            # over on turnComplete/interrupted. An id has to survive that whole
            # run, or the client files every fragment as its own caption -- and
            # the reducers drop those for carrying no item_id.
            state = {"in_item": client.next_item("in"), "in_text": "",
                     "out_item": client.next_item("out"), "out_text": ""}
            async for raw in up:
                msg = json.loads(raw)
                if DEBUG and not (msg.get("serverContent") or {}).get("modelTurn"):
                    log.info("gemini up: %s", str(msg)[:200])
                if "toolCall" in msg:
                    # Run the loop through the client, in OpenAI's function_call
                    # shape. The run stays OPEN: no response.done until the client
                    # returns the result and the model produces its answer.
                    for call in (msg["toolCall"].get("functionCalls") or []):
                        if call.get("id"):
                            names[call["id"]] = call.get("name") or ""
                        await client.tool_call(call.get("id"), call.get("name"),
                                               json.dumps(call.get("args") or {}))
                    continue
                sc = msg.get("serverContent") or {}
                if sc.get("interrupted"):
                    # A barge-in, which is `speech_started` in the vocabulary the
                    # clients speak: that is the event both of them clear their
                    # queued playout on, so reporting the stop instead leaves the
                    # cut-off answer playing over the user.
                    await client.speech(True)
                for part in (sc.get("modelTurn") or {}).get("parts") or []:
                    blob = (part.get("inlineData") or {}).get("data")
                    if blob:
                        await client.audio(blob)
                it = (sc.get("inputTranscription") or {}).get("text")
                if it:
                    state["in_text"] += it
                    await client.input_transcript(it, state["in_item"])
                ot = (sc.get("outputTranscription") or {}).get("text")
                if ot:
                    state["out_text"] += ot
                    await client.transcript(ot, state["out_item"])
                if sc.get("interrupted"):
                    # The spoken answer is cut off here: close its caption and
                    # start a new utterance rather than appending over the top.
                    await client.transcript(state["out_text"], state["out_item"], final=True)
                    state["out_item"] = client.next_item("out")
                    state["out_text"] = ""
                if sc.get("turnComplete"):
                    await client.input_transcript(state["in_text"], state["in_item"], final=True)
                    await client.transcript(state["out_text"], state["out_item"], final=True)
                    state["in_item"] = client.next_item("in"); state["in_text"] = ""
                    state["out_item"] = client.next_item("out"); state["out_text"] = ""
                    await client.done()

        a = asyncio.create_task(to_vendor())
        b = asyncio.create_task(from_vendor())
        done, pending = await asyncio.wait({a, b}, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        # A vendor closing mid-stream must reach the client as an error, not a
        # silent drop: otherwise the app just goes quiet with no diagnosis.
        for task in done:
            exc = task.exception() if not task.cancelled() else None
            if exc is not None:
                await client.error("stream closed: %s" % str(exc)[:150], "upstream_closed")
            elif task is b:
                # The vendor ended the stream WITHOUT raising. Stay silent and the
                # client just sees a bare close with no reason -- always report it.
                await client.error("vendor closed the stream", "upstream_closed")


async def run_dashscope(client, model, instructions, key, voice=None, translate_to='', tools=None):
    url = DASHSCOPE_WS + model
    async with websockets.connect(url, additional_headers={"Authorization": "Bearer " + key},
                                  open_timeout=20, ssl=CTX, max_size=2 ** 22) as up:
        first = await asyncio.wait_for(up.recv(), timeout=20)
        if "session.created" not in str(first):
            await client.error("DashScope session rejected: %s" % str(first)[:160])
            return
        session = {"modalities": ["audio", "text"],
                   "input_audio_format": "pcm", "output_audio_format": "pcm",
                   "turn_detection": {"type": "server_vad",
                                      "create_response": True, "interrupt_response": True}}
        if instructions:
            session["instructions"] = instructions
        if tools:
            session["tools"] = tools
        if voice:
            # Several omni models reject the vendor's implicit default voice.
            session["voice"] = voice
        if "livetranslate" in model:
            # Different shape: top-level `translation.language` (docs), never the
            # `session` wrapper -- the wrapper is what produced
            # "Invalid translation parameter".
            await up.send(json.dumps({"type": "session.update",
                                      "translation": {"language": translate_to or "en"}}))
        else:
            await up.send(json.dumps({"type": "session.update", "session": session}))

        state = {"out_item": client.next_item("out"), "out_text": ""}

        async def to_vendor():
            async for raw in client.ws:
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                t = msg.get("type")
                if t == "input_audio_buffer.append" and msg.get("audio"):
                    await up.send(json.dumps({"type": "input_audio_buffer.append", "audio": msg["audio"]}))
                elif t == "conversation.item.create":
                    item = msg.get("item") or {}
                    if item.get("type") == "function_call_output":
                        await up.send(json.dumps({"type": "conversation.item.create", "item": {
                            "type": "function_call_output",
                            "call_id": item.get("call_id"),
                            "output": item.get("output") if isinstance(item.get("output"), str)
                                      else json.dumps(item.get("output")),
                        }}))
                        continue
                    text = "".join(p.get("text", "") for p in
                                   (item.get("content") or []) if p.get("text"))
                    if text:
                        await up.send(json.dumps({"type": "conversation.item.create", "item": {
                            "type": "message", "role": "user",
                            "content": [{"type": "input_text", "text": text}]}}))
                        await up.send(json.dumps({"type": "response.create"}))
                elif t == "response.cancel":
                    await up.send(json.dumps({"type": "response.cancel"}))

        async def from_vendor():
            async for raw in up:
                msg = json.loads(raw)
                t = msg.get("type") or ""
                if DEBUG and t != "response.audio.delta":
                    log.info("dashscope up: %s", str(msg)[:200])
                if t == "response.audio.delta" and msg.get("delta"):
                    await client.audio(msg["delta"])
                elif t == "response.audio_transcript.delta" and msg.get("delta"):
                    state["out_text"] += msg["delta"]
                    await client.transcript(msg["delta"], state["out_item"])
                elif t == "input_audio_buffer.speech_started":
                    await client.speech(True)
                elif t == "input_audio_buffer.speech_stopped":
                    await client.speech(False)
                elif t == "input_audio_buffer.committed":
                    pass
                elif t == "conversation.item.input_audio_transcription.completed":
                    await client.input_transcript(msg.get("transcript", ""),
                                                  msg.get("item_id") or client.next_item("in"),
                                                  final=True)
                elif t == "response.function_call_arguments.done":
                    await client.tool_call(msg.get("call_id"), msg.get("name"),
                                           msg.get("arguments") or "{}")
                elif t == "response.done":
                    await client.transcript(state["out_text"], state["out_item"], final=True)
                    state["out_item"] = client.next_item("out"); state["out_text"] = ""
                    await client.done()
                elif t == "error":
                    await client.error(str(msg.get("error"))[:200], "vendor_error")

        a = asyncio.create_task(to_vendor())
        b = asyncio.create_task(from_vendor())
        done, pending = await asyncio.wait({a, b}, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        # A vendor closing mid-stream must reach the client as an error, not a
        # silent drop: otherwise the app just goes quiet with no diagnosis.
        for task in done:
            exc = task.exception() if not task.cancelled() else None
            if exc is not None:
                await client.error("stream closed: %s" % str(exc)[:150], "upstream_closed")
            elif task is b:
                # The vendor ended the stream WITHOUT raising. Stay silent and the
                # client just sees a bare close with no reason -- always report it.
                await client.error("vendor closed the stream", "upstream_closed")


async def run_elevenlabs(client, model, instructions, key, voice=None, translate_to='', tools=None):
    """ElevenLabs Agents. Speech-to-speech over their own WS.

    Two shape differences from the other adapters:
      * audio is `user_audio_chunk`, base64, and the reply is `audio_event`;
      * there is NO end-of-response event, so `response.done` is synthesised from
        an idle gap in the audio stream -- otherwise a client that waits for it
        hangs forever after the agent stops talking.
    """
    url = ELEVEN_WS + ELEVEN_AGENT
    async with websockets.connect(url, additional_headers={"xi-api-key": key},
                                  open_timeout=20, ssl=CTX, max_size=2 ** 22) as up:
        first = await asyncio.wait_for(up.recv(), timeout=20)
        if "conversation_initiation_metadata" not in str(first):
            await client.error("ElevenLabs session rejected: %s" % str(first)[:160])
            return

        state = {"last_audio": 0.0, "sent_any": False, "closed": False}

        async def to_vendor():
            async for raw in client.ws:
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                t = msg.get("type")
                if t == "input_audio_buffer.append" and msg.get("audio"):
                    await up.send(json.dumps({"user_audio_chunk": msg["audio"]}))
                elif t == "conversation.item.create":
                    item = msg.get("item") or {}
                    if item.get("type") == "function_call_output":
                        # Client tools are declared on the AGENT, not per session,
                        # so this only fires for an agent that declares one.
                        result = item.get("output")
                        await up.send(json.dumps({
                            "type": "client_tool_result",
                            "tool_call_id": item.get("call_id"),
                            "result": result if isinstance(result, str) else json.dumps(result),
                            "is_error": bool(item.get("is_error"))}))
                        continue
                    # Text turns are not part of the Agents WS contract; say so
                    # rather than silently swallowing the message.
                    await client.error("text turns are not supported on this lane", "unsupported")

        async def from_vendor():
            async for raw in up:
                msg = json.loads(raw)
                t = msg.get("type")
                if t == "audio":
                    b = (msg.get("audio_event") or {}).get("audio_base_64")
                    if b:
                        state["last_audio"] = time.monotonic()
                        state["sent_any"] = True
                        await client.audio(b)
                elif t == "user_transcript":
                    txt = (msg.get("user_transcription_event") or {}).get("user_transcript")
                    # One final caption per utterance: this lane sends no deltas.
                    if txt:
                        await client.input_transcript(txt, client.next_item("in"), final=True)
                elif t == "agent_response":
                    txt = (msg.get("agent_response_event") or {}).get("agent_response")
                    if txt:
                        state.setdefault("out_item", client.next_item("out"))
                        state["out_text"] = state.get("out_text", "") + txt
                        await client.transcript(txt, state["out_item"])
                elif t == "client_tool_call":
                    call = msg.get("client_tool_call") or {}
                    await client.tool_call(call.get("tool_call_id"), call.get("tool_name"),
                                           json.dumps(call.get("parameters") or {}))
                elif t == "interruption":
                    await client.speech(True)
                elif t == "ping":
                    await up.send(json.dumps({"type": "pong",
                                              "event_id": (msg.get("ping_event") or {}).get("event_id")}))
                elif t == "error":
                    await client.error(str(msg)[:180], "vendor_error")

        async def idle_watchdog():
            """ElevenLabs never says 'done'; infer it from silence."""
            while not state["closed"]:
                await asyncio.sleep(0.3)
                if state["sent_any"] and time.monotonic() - state["last_audio"] > 0.8:
                    state["sent_any"] = False
                    # This lane never says "done", so the caption is closed here
                    # too -- otherwise every caption stays incomplete forever.
                    if state.get("out_text"):
                        await client.transcript(state["out_text"], state["out_item"], final=True)
                        state["out_item"] = client.next_item("out"); state["out_text"] = ""
                    await client.done()

        a = asyncio.create_task(to_vendor())
        b = asyncio.create_task(from_vendor())
        c = asyncio.create_task(idle_watchdog())
        done, pending = await asyncio.wait({a, b}, return_when=asyncio.FIRST_COMPLETED)
        state["closed"] = True
        for task in list(pending) + [c]:
            task.cancel()
        for task in done:
            exc = task.exception() if not task.cancelled() else None
            if exc is not None:
                await client.error("stream closed: %s" % str(exc)[:150], "upstream_closed")
            elif task is b:
                # The vendor ended the stream WITHOUT raising. Stay silent and the
                # client just sees a bare close with no reason -- always report it.
                await client.error("vendor closed the stream", "upstream_closed")


ADAPTERS = {"gemini": run_gemini, "dashscope": run_dashscope, "elevenlabs": run_elevenlabs}


async def handler(ws):
    if not permitted(ws.request.headers if hasattr(ws, "request") else {}):
        await ws.close(code=1008, reason="unauthorized")
        return
    path = (ws.request.path if hasattr(ws, "request") else "/v1/realtime/ws")
    query = dict(
        pair.split("=", 1) for pair in
        (path.split("?", 1)[1] if "?" in path else "").split("&") if "=" in pair)
    model = query.get("model", "")
    route = ROUTES.get(model)
    client = Client(ws)
    if not route:
        await client.error("unknown model %r" % model[:60], "invalid_model")
        await ws.close(code=1008, reason="unknown model")
        return
    vendor, upstream_model, provider, kind, voice = route
    try:
        key = await vendor_key(provider)
    except Exception as exc:
        await client.error("no credential for %s: %s" % (provider, str(exc)[:80]), "no_key")
        await ws.close(code=1011)
        return

    instructions = ""
    translate_to = ""
    vendor_tools = None
    gemini_tools, chat_tools = [], []
    try:
        # The client normally opens with session.update. Read it so the system
        # instruction can be applied at vendor setup; anything else is dropped
        # (never echoed back at the client).
        raw = await asyncio.wait_for(ws.recv(), timeout=2.0)
        msg = json.loads(raw)
        instructions, translate_to, gemini_tools, chat_tools = session_request(msg)
        if msg.get("type") != "session.update":
            log.info("bridge: dropped unexpected first frame %r" % str(msg.get("type"))[:40])
    except asyncio.TimeoutError:
        pass  # client will send it later; adapters tolerate a missing instruction
    except Exception:
        pass

    # Gemini wants flat declarations, DashScope chat-style ones; each adapter gets
    # the dialect it accepts (or None, so it omits the field entirely).
    if gemini_tools or chat_tools:
        vendor_tools = gemini_tools if vendor == "gemini" else chat_tools
    rate = OUTPUT_RATE.get(vendor, 24000)
    await client.emit({"type": "session.created", "session": {
        "model": model, "vendor": vendor, "kind": kind,
        "audio": {"input": "pcm16/16000", "output": "pcm16/%d" % rate}}})
    log.info("bridge %s -> %s (%s)", model, vendor, upstream_model)
    try:
        # One bad key in a pool used to take the whole lane down (qwen3.8: HTTP 401 on the
        # handshake while two other keys opened fine). A rejected handshake has sent no
        # audio yet, so it is safe to draw a fresh key and open again.
        for attempt in range(KEY_ATTEMPTS):
            try:
                await ADAPTERS[vendor](client, upstream_model, instructions, key, voice,
                                       translate_to, vendor_tools)
                break
            except Exception as exc:
                if attempt + 1 < KEY_ATTEMPTS and rejected_key(exc):
                    log.warning("bridge %s: key rejected (%s); retrying with a fresh key", model, exc)
                    key = await vendor_key(provider)
                    continue
                raise
    except Exception as exc:
        log.warning("bridge %s ended: %s", model, exc)
        await client.error(str(exc)[:160])
    finally:
        try:
            await ws.close()
        except Exception:
            pass


def share_socket(path):
    """Let the sealed helm connect, without letting anyone else.

    The chrooted helm runs as a different user, so the socket has to be
    group-readable and group-writable -- the same trick model-broker.mjs uses
    on the model socket. A missing group must not take the bridge down: the
    owner's lanes are served over TCP and do not care.
    """
    try:
        gid = grp.getgrnam(UNIX_GROUP).gr_gid
    except KeyError:
        log.warning("unix group %r does not exist; socket stays owner-only", UNIX_GROUP)
        return
    try:
        os.chown(path, -1, gid)
        os.chmod(path, 0o660)
    except OSError as exc:
        log.warning("could not share %s with %s: %s", path, UNIX_GROUP, exc)


async def main():
    from websockets.asyncio.server import unix_serve
    async with contextlib.AsyncExitStack() as stack:
        # Both listeners, one process: the vendor key pools, the rotation and
        # the health state are shared, and the handler is transport-agnostic.
        await stack.enter_async_context(
            websockets.serve(handler, "127.0.0.1", PORT, max_size=2 ** 22, ping_interval=20))
        log.info("realtime bridge on 127.0.0.1:%d" % PORT)
        if UNIX_PATH:
            # A stale socket from a killed process would fail the bind.
            try:
                os.unlink(UNIX_PATH)
            except FileNotFoundError:
                pass
            await stack.enter_async_context(
                unix_serve(handler, UNIX_PATH, max_size=2 ** 22, ping_interval=20))
            share_socket(UNIX_PATH)
            log.info("realtime bridge on unix socket %s (group %s)" % (UNIX_PATH, UNIX_GROUP))
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
