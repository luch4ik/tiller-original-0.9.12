"""webchain — keyless multi-backend web search with failover, hedging and a shared circuit breaker.

Stdlib + ``requests`` only, no Hermes imports, so the same file serves:
  * the owner Hermes plugin  /root/.hermes/plugins/web-local   (hot-reloaded on mtime change)
  * the private Tiller web worker docs/ops/private-web-worker.py (gf / leon, via the model broker)
  * the canary /usr/local/sbin/hermes-web-canary

Search walk (2026-11-03 bench from the VPS, 8 mixed EN/HE/RU/YouTube/price/news queries):
  parallel 8/8 ~1.0s · firecrawl 8/8 ~1.2s · exa 8/8 raw ~0.8s (keyless MCP shape flaps) ·
  keenable 8/8 ~2.1s · ddgs 0-5/8 (VPS exit IP is blocked by most engines) -> last resort.

Behaviour:
  * ordered walk; an error OR an empty result fails over to the next backend at once;
  * hedging: if the running backend has not answered after HEDGE_AFTER s the next one is
    started in parallel and the first non-empty answer wins (cuts tail latency);
  * hard per-backend timeout and an overall deadline, so a call can never hang a turn;
  * circuit breaker with health memory in a JSON file shared by every process of the same
    user: 2 consecutive errors open a backend for 30s, doubling up to 10 min; open backends
    are skipped (tried only if everything healthy failed) and retried after the cooldown;
    a success closes it. The canary re-probes stale/open backends so recovery is noticed
    even without traffic.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import re
import tempfile
import threading
import time
import uuid
from typing import Any, Callable, Dict, List, Optional

logger = logging.getLogger("webchain")

VERSION = "2026-11-03.1"
ORDER = ("parallel", "firecrawl", "exa", "keenable", "ddgs")
BACKEND_TIMEOUT = 8.0      # per backend request (connect+read)
HEDGE_AFTER = 2.5          # start the next backend if the current one is still silent
DEADLINE = 14.0            # whole search
OPEN_AFTER = 2             # consecutive errors before the breaker opens
BASE_COOLDOWN = 30.0
MAX_COOLDOWN = 600.0
EMPTY_STREAK_OPEN = 4      # consecutive empty answers (different queries) -> short open
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
_SESSION = uuid.uuid4().hex  # Parallel free-tier rate-limit correlation id, per process


class Empty(Exception):
    """Backend answered but had no results."""


# ---------------------------------------------------------------- health memory
def default_state_path() -> str:
    env = os.environ.get("WEBCHAIN_STATE")
    if env:
        return env
    home = os.environ.get("HERMES_HOME") or ""
    if home and os.access(home, os.W_OK):
        return os.path.join(home, "cache", "webchain", "health.json")
    return os.path.join(tempfile.gettempdir(), "webchain-health.json")


class Health:
    """Tiny JSON health store; best-effort (lost updates under races are acceptable)."""

    def __init__(self, path: Optional[str] = None):
        self.path = path or default_state_path()
        self._lock = threading.Lock()
        self._mem: Dict[str, Dict[str, Any]] = {}

    def load(self) -> Dict[str, Dict[str, Any]]:
        try:
            with open(self.path, encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, dict):
                self._mem = {k: v for k, v in data.items() if isinstance(v, dict)}
        except Exception:  # noqa: BLE001 — missing/corrupt == fresh
            pass
        return self._mem

    def _save(self, data: Dict[str, Dict[str, Any]]) -> None:
        try:
            d = os.path.dirname(self.path)
            os.makedirs(d, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=d, prefix=".health-")
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(data, fh, indent=0, sort_keys=True)
            os.replace(tmp, self.path)
        except Exception as exc:  # noqa: BLE001
            logger.debug("webchain health save failed: %s", exc)

    def is_open(self, name: str, now: Optional[float] = None) -> bool:
        row = self._mem.get(name) or {}
        return float(row.get("open_until") or 0) > (now or time.time())

    def record(self, name: str, outcome: str, dt: float, err: str = "") -> None:
        """outcome: ok | empty | error"""
        with self._lock:
            data = self.load()
            row = data.setdefault(name, {})
            now = time.time()
            row["last"] = now
            row["last_outcome"] = outcome
            if outcome == "ok":
                row.update(fail=0, empty=0, open_until=0, last_ok=now)
                prev = float(row.get("ewma") or dt)
                row["ewma"] = round(prev * 0.7 + dt * 0.3, 3)
            elif outcome == "empty":
                row["empty"] = int(row.get("empty") or 0) + 1
                if row["empty"] >= EMPTY_STREAK_OPEN:
                    row["open_until"] = now + BASE_COOLDOWN
            else:
                row["fail"] = int(row.get("fail") or 0) + 1
                row["last_err"] = (err or "")[:200]
                if row["fail"] >= OPEN_AFTER:
                    cool = min(MAX_COOLDOWN, BASE_COOLDOWN * 2 ** (row["fail"] - OPEN_AFTER))
                    row["open_until"] = now + cool
                    logger.warning("webchain: %s breaker open for %.0fs after %d errors (%s)",
                                   name, cool, row["fail"], row["last_err"][:120])
            self._save(data)


# ---------------------------------------------------------------- backends
def _requests():
    import requests  # lazy: keeps import of this module cheap
    return requests


def _clip(text: Any, n: int = 600) -> str:
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    return text[:n]


def _mcp(url: str, tool: str, arguments: Dict[str, Any], timeout: float) -> str:
    """JSON-RPC tools/call; returns the first text item ('' for a valid empty result)."""
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}
    r = _requests().post(url, json=payload, timeout=(min(4.0, timeout), timeout), headers={
        "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "User-Agent": "hermes-agent"})
    if r.status_code >= 400:
        raise RuntimeError(f"HTTP {r.status_code}: {r.text[:160]}")
    # Decode explicitly: Exa's SSE reply has no charset, so requests' r.text would be latin-1
    # mojibake, and str.splitlines() then splits inside the JSON on bytes like 0x85 (that was the
    # intermittent "Unrecognized MCP response shape" on Cyrillic/Hebrew/CJK queries).
    body = r.content.decode("utf-8", errors="replace").strip()
    cands = [body] if body.startswith("{") else []
    cands += [ln.rstrip("\r")[6:] for ln in body.split("\n") if ln.startswith("data: ")]
    seen_result = False
    for c in cands:
        try:
            data = json.loads(c)
        except ValueError:
            continue
        if data.get("error"):
            raise RuntimeError(str(data["error"].get("message") if isinstance(data["error"], dict) else data["error"])[:200])
        res = data.get("result")
        if not isinstance(res, dict):
            continue
        seen_result = True
        texts = [x.get("text", "") for x in res.get("content") or [] if isinstance(x, dict)]
        if res.get("isError"):
            raise RuntimeError((" ".join(t for t in texts if t) or "MCP tool error")[:200])
        for t in texts:
            if t:
                return str(t)
    if seen_result:
        return ""
    raise RuntimeError(f"unrecognized MCP response ({r.headers.get('content-type', '?')}, {len(body)}B)")


def search_parallel(query: str, limit: int, timeout: float) -> List[Dict[str, str]]:
    text = _mcp("https://search.parallel.ai/mcp", "web_search",
                {"objective": query, "search_queries": [query], "session_id": _SESSION}, timeout)
    rows = (json.loads(text).get("results") or []) if text else []
    return [{"title": _clip(r.get("title"), 300), "url": r.get("url") or "",
             "description": _clip(" ".join(r.get("excerpts") or []))} for r in rows]


def search_firecrawl(query: str, limit: int, timeout: float) -> List[Dict[str, str]]:
    r = _requests().post("https://api.firecrawl.dev/v2/search", json={"query": query, "limit": max(1, min(limit, 10))},
                         headers={"Content-Type": "application/json"}, timeout=(min(4.0, timeout), timeout))
    if r.status_code >= 400:
        raise RuntimeError(f"HTTP {r.status_code}: {r.text[:160]}")
    data = r.json().get("data") or {}
    rows = data.get("web") if isinstance(data, dict) else data
    return [{"title": _clip(x.get("title"), 300), "url": x.get("url") or "",
             "description": _clip(x.get("description") or x.get("markdown"))} for x in rows or []]


def _parse_exa(text: str) -> List[Dict[str, str]]:
    out = []
    for block in (text or "").split("\n---\n"):
        title = url = ""
        hl: List[str] = []
        in_hl = False
        for s in map(str.strip, block.splitlines()):
            if s.startswith("Title:"):
                title = s[6:].strip()
            elif s.startswith("URL:"):
                url = s[4:].strip()
            elif in_hl and s and not s.startswith(("Title:", "URL:", "Published:", "Author:", "Highlights:")):
                hl.append(s)
            if s.startswith(("Title:", "URL:", "Published:", "Author:", "Highlights:")):
                in_hl = s.startswith("Highlights:")
        if url:
            out.append({"title": _clip(title, 300), "url": url, "description": _clip(" ".join(hl))})
    return out


def search_exa(query: str, limit: int, timeout: float) -> List[Dict[str, str]]:
    return _parse_exa(_mcp("https://mcp.exa.ai/mcp", "web_search_exa", {"query": query, "numResults": max(1, min(limit, 10))}, timeout))


def search_keenable(query: str, limit: int, timeout: float) -> List[Dict[str, str]]:
    r = _requests().post("https://api.keenable.ai/v1/search/public", json={"query": query, "max_results": max(1, min(limit, 10))},
                         headers={"X-Keenable-Title": "hermes-agent", "Content-Type": "application/json"},
                         timeout=(min(4.0, timeout), timeout))
    if r.status_code >= 400:
        raise RuntimeError(f"HTTP {r.status_code}: {r.text[:160]}")
    return [{"title": _clip(x.get("title"), 300), "url": x.get("url") or "",
             "description": _clip(x.get("snippet") or x.get("description"))} for x in r.json().get("results") or []]


def search_ddgs_inprocess(query: str, limit: int, timeout: float) -> List[Dict[str, str]]:
    """In-process ddgs (only for disposable worker processes; Hermes injects its isolated provider)."""
    from ddgs import DDGS
    hits = DDGS(timeout=min(6, int(timeout))).text(query, max_results=max(1, limit), backend="auto")
    return [{"title": _clip(h.get("title"), 300), "url": h.get("href") or h.get("url") or "",
             "description": _clip(h.get("body"))} for h in hits or []]


BACKENDS: Dict[str, Callable[[str, int, float], List[Dict[str, str]]]] = {
    "parallel": search_parallel, "firecrawl": search_firecrawl, "exa": search_exa,
    "keenable": search_keenable, "ddgs": search_ddgs_inprocess,
}


# ---------------------------------------------------------------- the chain
def _norm(rows: List[Dict[str, str]], limit: int) -> List[Dict[str, Any]]:
    out, seen = [], set()
    for r in rows:
        url = (r.get("url") or "").strip()
        if not url.startswith(("http://", "https://")) or url in seen:
            continue
        seen.add(url)
        out.append({"title": r.get("title") or url, "url": url, "description": r.get("description") or "",
                    "position": len(out) + 1})
        if len(out) >= limit:
            break
    return out


def search(query: str, limit: int = 5, *, order=ORDER, backends: Optional[Dict[str, Callable]] = None,
           health: Optional[Health] = None, deadline: float = DEADLINE, hedge_after: float = HEDGE_AFTER,
           backend_timeout: float = BACKEND_TIMEOUT) -> Dict[str, Any]:
    """Returns {"success", "results"|"error", "served_by", "latency", "tried"}; never raises."""
    t0 = time.time()
    query = (query or "").strip()
    limit = max(1, min(int(limit or 5), 20))
    if not query:
        return {"success": False, "error": "empty query", "tried": []}
    fns = dict(BACKENDS, **(backends or {}))
    health = health or Health()
    health.load()
    names = [n for n in order if n in fns]
    healthy = [n for n in names if not health.is_open(n)]
    walk = healthy + [n for n in names if n not in healthy]  # open breakers only as last resort
    results: "queue.Queue" = queue.Queue()
    tried: List[str] = []
    errors: List[str] = []

    def run(name: str) -> None:
        s = time.time()
        try:
            rows = _norm(fns[name](query, limit, backend_timeout), limit)
            if not rows:
                raise Empty()
            health.record(name, "ok", time.time() - s)
            results.put((name, rows, None))
        except Empty:
            health.record(name, "empty", time.time() - s)
            results.put((name, None, "no results"))
        except Exception as exc:  # noqa: BLE001
            msg = f"{type(exc).__name__}: {exc}"[:200]
            health.record(name, "error", time.time() - s, msg)
            results.put((name, None, msg))

    def launch() -> bool:
        if not walk:
            return False
        name = walk.pop(0)
        tried.append(name)
        threading.Thread(target=run, args=(name,), daemon=True, name=f"webchain-{name}").start()
        return True

    running = 1 if launch() else 0
    while running:
        remaining = deadline - (time.time() - t0)
        if remaining <= 0:
            break
        try:
            name, rows, err = results.get(timeout=min(hedge_after, remaining))
        except queue.Empty:
            running += 1 if launch() else 0  # hedge: start the next one alongside
            continue
        running -= 1
        if rows:
            dt = round(time.time() - t0, 2)
            logger.info("webchain search served by %s in %.2fs (tried %s): %r", name, dt, ",".join(tried), query[:120])
            return {"success": True, "results": rows, "served_by": name, "latency": dt, "tried": tried}
        errors.append(f"{name}: {err}")
        if not running:
            running += 1 if launch() else 0
    dt = round(time.time() - t0, 2)
    if not errors:
        errors.append("deadline exceeded")
    all_empty = all(e.endswith("no results") for e in errors)
    logger.warning("webchain search failed in %.2fs (tried %s): %r — %s", dt, ",".join(tried), query[:120], "; ".join(errors)[:300])
    return {"success": False, "latency": dt, "tried": tried,
            "error": ("No results found for this query on any search backend; try different or fewer words."
                      if all_empty else "All search backends failed: " + "; ".join(errors)[:600])}


# ---------------------------------------------------------------- remote readers (extract fallbacks)
def read_jina(url: str, timeout: float) -> Dict[str, str]:
    r = _requests().get("https://r.jina.ai/" + url, headers={"Accept": "application/json", "X-Return-Format": "markdown"},
                        timeout=(min(4.0, timeout), timeout))
    if r.status_code >= 400:
        raise RuntimeError(f"HTTP {r.status_code}: {r.text[:160]}")
    d = r.json().get("data") or {}
    return {"title": d.get("title") or "", "content": d.get("content") or ""}


def read_firecrawl(url: str, timeout: float) -> Dict[str, str]:
    r = _requests().post("https://api.firecrawl.dev/v2/scrape", json={"url": url, "formats": ["markdown"]},
                         headers={"Content-Type": "application/json"}, timeout=(min(4.0, timeout), timeout))
    if r.status_code >= 400:
        raise RuntimeError(f"HTTP {r.status_code}: {r.text[:160]}")
    d = r.json().get("data") or {}
    return {"title": (d.get("metadata") or {}).get("title") or "", "content": d.get("markdown") or ""}


def read_parallel(url: str, timeout: float) -> Dict[str, str]:
    text = _mcp("https://search.parallel.ai/mcp", "web_fetch",
                {"urls": [url], "objective": "Full page content", "session_id": _SESSION}, timeout)
    rows = (json.loads(text).get("results") or []) if text else []
    if not rows:
        return {"title": "", "content": ""}
    r = rows[0]
    return {"title": r.get("title") or "", "content": r.get("full_content") or r.get("content") or "\n\n".join(r.get("excerpts") or [])}


READERS: Dict[str, Callable[[str, float], Dict[str, str]]] = {"firecrawl-read": read_firecrawl, "jina": read_jina, "parallel-read": read_parallel}


_WALL = re.compile(r"\b(403|forbidden|access denied|just a moment|attention required|captcha|are you a robot|404|not found)\b", re.I)


def remote_read(url: str, *, health: Optional[Health] = None, timeout: float = 15.0,
                order=("firecrawl-read", "jina", "parallel-read"), min_chars: int = 300) -> Dict[str, Any]:
    """Sequential remote readers (JS-rendering / bot-wall bypass). Never raises."""
    health = health or Health()
    health.load()
    walk = [n for n in order if not health.is_open(n)] + [n for n in order if health.is_open(n)]
    errors = []
    for name in walk:
        s = time.time()
        try:
            d = READERS[name](url, timeout)
            content = (d.get("content") or "").strip()
            if len(content) < min_chars or (len(content) < 1500 and _WALL.search((d.get("title") or "") + " " + content[:300])):
                raise Empty()
            health.record(name, "ok", time.time() - s)
            logger.info("webchain read served by %s in %.2fs: %s", name, time.time() - s, url[:160])
            return {"success": True, "served_by": name, **d}
        except Empty:
            health.record(name, "empty", time.time() - s)
            errors.append(f"{name}: no content")
        except Exception as exc:  # noqa: BLE001
            health.record(name, "error", time.time() - s, str(exc))
            errors.append(f"{name}: {type(exc).__name__}: {str(exc)[:120]}")
    return {"success": False, "error": "; ".join(errors)}
