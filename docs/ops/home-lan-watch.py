#!/home/example/.venvs/tuya/bin/python
"""home-lan-watch — realtime LAN Tuya listener feeding the Tiller home feed.

Holds a persistent tinytuya session on the zigbee gateway (sub-device DP
changes arrive as async pushes {"data":{"cid","dps"}} — wall presses, door and
motion sensors included, zero cloud) plus one on the Wi-Fi curtain switch.
Changes are PUT to the hermes /up shim as a rolling window; the VPS
relay-tuya-bridge tails that upload into its event ring ~1 s later.

2026-11-28 rewrite. tinytuya reports failures as dicts ({"Err": "914"}), not
exceptions, and the old loop treated every reply as data: a dead session
looped silently. curtain2 went quiet on 10-25 and the gateway on 11-17 while the
log still said "listening". Now:
  * every reply is classified; any frame (push or heartbeat echo) proves the
    session alive, and a session with no traffic for STALE_S is rebuilt;
  * an unreachable device is re-discovered (lan_address: DHCP moves and the
    protocol version from its broadcast) instead of being redialled forever;
  * a rejected key (Err 914 — the devices were re-paired) is reported once and
    retried slowly, or at once when tuya-rekey rewrites the key file;
  * session + upload health go to STATUS_FILE and ride along in every upload,
    so the bridge can say WHY the house is dark;
  * upload failures say why (exception class), on change and every 10 min.
Keys come from home_devices (0600 file written by tuya-rekey), never this file.

Only CHANGES are emitted: status replies right after a (re)connect prime the
last-value map silently, so a restart never floods the feed with stale state.
"""
import json
import os
import sys
import threading
import time

import requests
import tinytuya

sys.path.insert(0, os.path.expanduser("~/bin"))
import home_devices  # noqa: E402
import lan_address   # noqa: E402

# 2026-11-28: legacy.example.invalid lapsed at the registrar; example.invalid carries the
# same /up shim and bearer auth.
FEED_URL = os.environ.get("TILLER_HOME_FEED_URL", "https://hermes.example.invalid/up/home-lan-events.json")
ENV_FILE = os.path.expanduser("~/.config/occupancy-push.env")
STATE_DIR = os.path.expanduser("~/.local/state/tiller")
STATE_FILE = os.environ.get("TILLER_HOME_OUTBOX", os.path.join(STATE_DIR, "home-lan-outbox.json"))
STATUS_FILE = os.environ.get("TILLER_HOME_WATCH_STATUS", os.path.join(STATE_DIR, "home-lan-watch.status.json"))
HEARTBEAT_S = 8.0
STALE_S = 45.0           # no frame at all (push or heartbeat echo) for this long -> rebuild
RECONNECT_S = 5.0
RECONNECT_MAX_S = 60.0
KEY_RETRY_S = 600.0      # a rejected key won't fix itself: retry slowly, or when the key file changes
STATUS_EVERY_S = 15.0
UPLOAD_LOG_EVERY_S = 600.0
ROLLING = 100

# Feed names since 2026-08 (telemetry continuity): the owner's room names.
CURTAIN_NODE = home_devices.KITCHEN_CURTAIN_NODE
NODE_NAMES = {
    CURTAIN_NODE: {"1": "kitchen curtain close", "2": "kitchen curtain open"},
}
for _target, (_node, _dp, _code, _label) in home_devices.SWITCHES.items():
    NODE_NAMES.setdefault(_node, {})[str(_dp)] = _label.lower()
SENSOR_LABELS = {"0000000000000001": "Door Sensor", "0000000000000002": "Motion Sensor",
                 "000000000000000a": "Scene button"}
# The IR blaster is deliberately absent: remote sends are command noise.
WATCHED_NODES = set(NODE_NAMES) | set(SENSOR_LABELS)

_lock = threading.Lock()
_records = []            # rolling window, newest last
_seq = int(time.time())
_last = {}               # (deviceId, code) -> value
_quiet_until = 0.0       # (re)connect status replies land here — prime, don't emit
_dirty = threading.Event()
_registry = home_devices.load()
_registry_mtime = None
_upload = {"state": "starting", "since": time.time(), "last_ok_at": None, "error": None}
_status_lock = threading.Lock()


def log(message):
    print(f"{time.strftime('%F %T')} {message}", flush=True)


def registry():
    """The device registry, reloaded when tuya-rekey rewrites the file."""
    global _registry, _registry_mtime
    try:
        mtime = os.stat(home_devices.CONFIG).st_mtime
    except OSError:
        mtime = None
    if mtime != _registry_mtime:
        _registry = home_devices.load()
        _registry_mtime = mtime
    return _registry


def config_mtime():
    try:
        return os.stat(home_devices.CONFIG).st_mtime
    except OSError:
        return None


def env_value(name):
    try:
        with open(ENV_FILE) as handle:
            for line in handle:
                line = line.strip()
                if line.startswith(name + "="):
                    value = line.split("=", 1)[1].strip()
                    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                        value = value[1:-1]
                    return value
    except OSError:
        pass
    return None


# ------------------------------------------------------------------ replay

def persist_records():
    """Called under _lock. Never store device keys in the replay file."""
    os.makedirs(os.path.dirname(STATE_FILE), mode=0o700, exist_ok=True)
    temporary = STATE_FILE + ".tmp"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump({"seq": _seq, "records": _records}, handle)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, STATE_FILE)


def restore_records():
    global _seq
    try:
        with open(STATE_FILE) as handle:
            saved = json.load(handle)
        rows = saved.get("records", [])
        if not isinstance(rows, list):
            return
        cutoff = time.time() * 1000 - 7 * 86400000
        _records.extend([r for r in rows if isinstance(r, dict) and isinstance(r.get("ts"), (int, float))
                         and r["ts"] >= cutoff][-ROLLING:])
        _seq = max(_seq, int(saved.get("seq", 0)))
        if _records:
            _dirty.set()
    except (OSError, ValueError, TypeError):
        log("home replay unavailable; starting with no historical replay")


def emit(device_id, name, code, value):
    now = time.time()
    with _lock:
        prior = _last.get((device_id, code), "__unseen__")
        _last[(device_id, code)] = value
        if now < _quiet_until:
            return  # connect-time status dump: prime the map, emit nothing
        if prior == value:
            return  # echo/no-op
        _records.append({"ts": int(now * 1000), "deviceId": device_id, "name": name,
                         "code": code, "value": value, "kind": "report", "source": "lan"})
        del _records[:-ROLLING]
        try:
            persist_records()
        except OSError:
            log("home replay write failed; memory-only until storage recovers")
    _dirty.set()


# ---------------------------------------------------------------- payloads

def handle_gateway_payload(data):
    if not isinstance(data, dict):
        return False
    inner = data.get("data") if isinstance(data.get("data"), dict) else data
    cid = inner.get("cid") or data.get("cid")
    dps = inner.get("dps")
    if not cid or not isinstance(dps, dict) or str(cid) == home_devices.IR_BLASTER_NODE:
        return False
    reg = registry()
    cid = str(cid)
    if cid not in WATCHED_NODES and not reg.has_node(cid):
        return False         # not ours to report (a node the key file does not list)
    device_id = reg.device_id_for_node(cid)
    if not device_id:
        return False
    mapping = reg.dps(device_id, "switch2" if cid in NODE_NAMES else None)
    for dp, value in dps.items():
        dp = str(dp)
        code = mapping.get(dp, f"dp_{dp}")
        name = NODE_NAMES.get(cid, {}).get(dp) or SENSOR_LABELS.get(cid) or (
            "kitchen curtain" if cid == CURTAIN_NODE else reg.name(device_id))
        emit(device_id, name, code, value)
    return True


def handle_curtain_payload(data):
    if not isinstance(data, dict):
        return False
    dps = data.get("dps")
    if isinstance(data.get("data"), dict) and not dps:
        dps = data["data"].get("dps")
    if not isinstance(dps, dict):
        return False
    reg = registry()
    mapping = reg.dps(home_devices.CURTAIN2_ID, "curtain2")
    for dp, value in dps.items():
        emit(home_devices.CURTAIN2_ID, "curtain 2", mapping.get(str(dp), f"dp_{dp}"), value)
    return True


def unwrap(data):
    """tinytuya 1.20 can hand a gateway's frame back as (child, result)."""
    if isinstance(data, tuple) and len(data) == 2:
        child, data = data
        cid = getattr(child, "cid", None)
        if isinstance(data, dict) and cid and "cid" not in data:
            data = {**data, "cid": cid}
    return data


def classify(reply):
    """None for data/heartbeat, a fatal reason (the session is gone), or
    "nonfatal:<Err>" for a frame tinytuya could not use (the session lives on:
    the v3.5 gateway answers some queries with frames tinytuya flags 904)."""
    if isinstance(reply, dict) and "Err" in reply and not isinstance(reply.get("dps"), dict):
        err = str(reply.get("Err"))
        if err == "914":
            return "key_rejected"
        if err in ("901", "905"):
            return "unreachable"
        if err == "902":
            return None          # a receive timeout is just a quiet house
        return f"nonfatal:{err}"
    return None


# ---------------------------------------------------------------- sessions

class Watch:
    def __init__(self, label, endpoint, handler):
        self.label = label
        self.endpoint = endpoint      # registry -> {"id","ip","version","key"}
        self.handler = handler
        self.state = "starting"
        self.since = time.time()
        self.error = None
        self.where = {}
        self.last_rx = None
        self.last_event = None
        self.last_odd = 0.0

    def set(self, state, error=None):
        changed = state != self.state
        self.state, self.error = state, error
        if changed:
            self.since = time.time()
            log(f"{self.label}: {state}" + (f" ({error})" if error else ""))
            write_status()
            _dirty.set()

    def describe(self):
        out = {"state": self.state, "since": int(self.since * 1000), "error": self.error,
               "ip": self.where.get("ip"), "protocol": self.where.get("version"),
               "last_rx_at": int(self.last_rx * 1000) if self.last_rx else None,
               "last_event_at": int(self.last_event * 1000) if self.last_event else None}
        if self.label == "curtain2" and self.state == "listening":
            # Current values, so homectl need not open a competing connection.
            with _lock:
                out["status"] = {code: value for (device_id, code), value in _last.items()
                                 if device_id == home_devices.CURTAIN2_ID and not code.startswith("dp_")}
        return out


def wait_for_key(watch, seconds):
    """Sleep until the key file changes or `seconds` pass."""
    before = config_mtime()
    end = time.time() + seconds
    while time.time() < end:
        time.sleep(5)
        if config_mtime() != before:
            log(f"{watch.label}: key file changed; retrying")
            return


def connect(watch):
    """A connected tinytuya device, or None after recording why."""
    global _quiet_until
    ep = watch.endpoint(registry())
    if not ep.get("key"):
        watch.set("config_missing", registry().error or "no local key for this device")
        wait_for_key(watch, KEY_RETRY_S)
        return None
    held = home_devices.rejected(ep["id"], ep["key"])
    if held:
        # Rejected recently with this very key: negotiating again risks
        # locking the device (tinytuya #581). Wait for tuya-rekey.
        watch.where = {"ip": held.get("ip"), "version": held.get("version")}
        watch.set("key_rejected", "key rejected earlier; waiting for a new key (tuya-rekey)")
        wait_for_key(watch, KEY_RETRY_S)
        return None
    where = lan_address.resolve(ep)
    watch.where = where
    if not where.get("found"):
        watch.set("unreachable", "not heard on the LAN")
        return None
    for attempt in (0, 1):
        device = tinytuya.Device(ep["id"], address=where["ip"], local_key=ep["key"],
                                 version=where["version"], persist=True)
        device.set_socketTimeout(HEARTBEAT_S)
        result = device._get_socket(False)
        if result is True:
            home_devices.clear_rejected(ep["id"])
            with _lock:
                _quiet_until = time.time() + 3.0
            device.status(nowait=True)  # nowait only: a blocking gateway status() trips Device22 detection
            return device
        close(device)
        reason = "key_rejected" if result == 914 else "unreachable"
        moved = lan_address.confirm(ep) if reason == "key_rejected" else lan_address.resolve(ep, force=True)
        if attempt == 0 and moved.get("found") and (moved["ip"], moved.get("version")) != (where["ip"], where["version"]):
            where = {**moved, "version": moved.get("version") or where["version"]}
            watch.where = where
            continue
        if attempt == 0 and reason == "key_rejected":
            time.sleep(2.0)        # 914 is also a failed handshake: one more try before believing it
            continue
        if reason == "key_rejected":
            home_devices.mark_rejected(ep["id"], ep["key"], where)
            watch.set("key_rejected", f"Err 914 at {where['ip']} v{where['version']}: re-paired, run tuya-rekey")
            wait_for_key(watch, KEY_RETRY_S)
        else:
            watch.set("unreachable", f"no session at {where['ip']}")
        return None
    return None


def close(device):
    try:
        device.close()
    except Exception:
        pass


def listen(watch):
    delay = RECONNECT_S
    while True:
        device = None
        try:
            device = connect(watch)
            if device is None:
                time.sleep(delay)
                delay = min(delay * 2, RECONNECT_MAX_S)
                continue
            watch.last_rx = time.time()
            watch.set("listening")
            delay = RECONNECT_S
            key_file = config_mtime()
            last_beat = time.time()
            while True:
                data = unwrap(device.receive())
                now = time.time()
                reason = classify(data)
                if reason and reason.startswith("nonfatal:"):
                    if now - watch.last_odd >= UPLOAD_LOG_EVERY_S:
                        log(f"{watch.label}: ignoring an unusable frame (Err {reason[9:]})")
                        watch.last_odd = now
                    data = None          # not data, but proof the socket is alive
                elif reason:
                    raise ConnectionError(reason)
                if data is not None or getattr(device, "raw_recv", None):
                    watch.last_rx = now      # pushes AND heartbeat echoes prove the session
                if data is not None and watch.handler(data):
                    watch.last_event = now
                if now - last_beat >= HEARTBEAT_S:
                    device.heartbeat(nowait=True)
                    last_beat = now
                if now - watch.last_rx > STALE_S:
                    raise ConnectionError("silent")
                if config_mtime() != key_file:
                    raise ConnectionError("key file changed")
        except ConnectionError as exc:
            reason = str(exc)
            watch.set("key_rejected" if reason == "key_rejected" else "reconnecting", reason)
            if reason == "key_rejected":
                ep = watch.endpoint(registry())
                home_devices.mark_rejected(ep["id"], ep.get("key"), watch.where)
                wait_for_key(watch, KEY_RETRY_S)
        except Exception as exc:  # never let one bad frame end the watch
            watch.set("reconnecting", type(exc).__name__)
        finally:
            if device is not None:
                close(device)
        time.sleep(RECONNECT_S)


GATEWAY = Watch("gateway", lambda reg: reg.gateway(), handle_gateway_payload)
CURTAIN2 = Watch("curtain2", lambda reg: reg.curtain2(), handle_curtain_payload)


# ------------------------------------------------------------------ status

def health():
    return {"updated_at": int(time.time() * 1000), "pid": os.getpid(),
            "config": registry().summary(),
            "sessions": {"gateway": GATEWAY.describe(), "curtain2": CURTAIN2.describe()},
            "upload": {**{k: v for k, v in _upload.items() if not k.startswith("_")},
                       "since": int(_upload["since"] * 1000),
                       "last_ok_at": int(_upload["last_ok_at"] * 1000) if _upload["last_ok_at"] else None}}


def write_status():
    with _status_lock:       # session threads and the status loop all write here
        try:
            os.makedirs(os.path.dirname(STATUS_FILE), mode=0o700, exist_ok=True)
            temporary = STATUS_FILE + ".tmp"
            with open(temporary, "w") as handle:
                json.dump(health(), handle)
            os.replace(temporary, STATUS_FILE)
        except OSError:
            pass


def status_loop():
    while True:
        write_status()
        time.sleep(STATUS_EVERY_S)


def upload_state(state, error=None):
    now = time.time()
    changed = state != _upload["state"]
    if state == "ok":
        _upload["last_ok_at"] = now
        if changed:
            log("home feed upload ok" + (" again" if _upload["state"] == "failing" else ""))
    elif changed or now - _upload.get("_logged", 0) >= UPLOAD_LOG_EVERY_S:
        log(f"home feed upload failing: {error}")
        _upload["_logged"] = now
    if changed:
        _upload["since"] = now
    _upload["state"], _upload["error"] = state, error


def uploader():
    global _seq
    key = env_value("UPLOAD_KEY")
    if not key:
        log(f"no UPLOAD_KEY in {ENV_FILE}; LAN feed is local-only (status file still written)")
        upload_state("disabled", "no UPLOAD_KEY")
        return
    session = requests.Session()
    session.trust_env = False    # interactive shells here export a flaky HTTP proxy
    retry_delay = 1.0
    while True:
        _dirty.wait(timeout=60)
        _dirty.clear()
        with _lock:
            _seq += 1
            del _records[:next((i for i, r in enumerate(_records)
                                if r["ts"] >= (time.time() - 7 * 86400) * 1000), len(_records))]
            try:
                persist_records()
            except OSError:
                log("home replay write failed; memory-only until storage recovers")
            body = {"seq": _seq, "host": "partsbox", "heartbeat_at": int(time.time() * 1000),
                    "last_observed_at": _records[-1]["ts"] if _records else None,
                    "records": list(_records)}
        body.update({k: v for k, v in health().items() if k in ("sessions", "config")})
        try:
            response = session.put(FEED_URL, data=json.dumps(body), timeout=10,
                                   headers={"Authorization": f"Bearer {key}", "X-Overwrite": "1",
                                            "Content-Type": "application/json"})
            if response.status_code >= 300:
                upload_state("failing", f"HTTP {response.status_code}")
                _dirty.set()
            else:
                upload_state("ok")
                retry_delay = 1.0
        except requests.RequestException as exc:
            # Never log the request: its headers carry the upload credential.
            upload_state("failing", type(exc).__name__)
            _dirty.set()
        if _dirty.is_set():
            time.sleep(retry_delay)
            retry_delay = min(60.0, retry_delay * 2)
        time.sleep(0.2)


def main():
    log(f"home-lan-watch starting (feed {FEED_URL}, keys {home_devices.CONFIG}: {registry().state})")
    restore_records()
    threading.Thread(target=status_loop, name="status", daemon=True).start()
    threading.Thread(target=uploader, name="uploader", daemon=True).start()
    # The Wi-Fi curtain accepts ONE local client (11-28: every second handshake
    # failed as 914 while this held a session), so holding it would lock homectl
    # out of the curtain. Its realtime changes come from home-watch2 (Smart Life
    # MQTT); TILLER_WATCH_CURTAIN2=1 brings the session back.
    if os.environ.get("TILLER_WATCH_CURTAIN2") == "1":
        threading.Thread(target=listen, name="curtain2", args=(CURTAIN2,), daemon=True).start()
    else:
        CURTAIN2.set("not_watched", "one-client device: homectl reads it, home-watch2 streams it")
    listen(GATEWAY)


if __name__ == "__main__":
    main()
