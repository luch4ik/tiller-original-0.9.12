#!/usr/bin/env python3
"""relay-tuya-bridge — localhost HTTP bridge over the tuya CLI.

Runs as root (the tuya CLI owns its cloud session under /root) and binds
127.0.0.1 only. The relay control plane queries it for the device shadow
and sends typed on/off commands. No other network surface exists.

Endpoints (all JSON):
  GET  /devices            list with online state
  GET  /snapshot           bounded live inventory with readable power state
  GET  /shadow/<id>        current status codes of one device
  POST /command            {"device_id","code","value"} → sets one code
  GET  /events?since=<id>  home-activity ring (cloud logs + LAN pushes)
  GET  /cast               cast bridge state; POST /cast one validated action

Events: the home-activity feed fuses two sources. A partsbox daemon PUTs
realtime LAN pushes to hermes (/up/home-lan-events.json, read here off
disk ~1s later) as source:"lan"; a demand-driven poller fetches Tuya cloud
device logs (types 5=command, 7=report) only while someone recently asked
for /events. The physical-press flag is a cloud-only judgement (a LAN push
looks identical for a wall press and an app command): a type-7 report with
no type-5 echo within ±20s is a human hand. A cloud report that matches a
recent unstamped LAN row stamps that row (re-emitted, same key, new id)
instead of duplicating it. Clients upsert by `key`, cursor by `id`.
"""
import importlib.machinery
import importlib.util
import ipaddress
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from home_ir import IrBridge, IrError
from home_tv import TvBridge, TvError

TUYA = "/usr/local/bin/tuya"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8660
CACHE_TTL = 20.0
SNAPSHOT_TTL = 60.0
# This is a systemd StateDirectory, deliberately separate from /root where the
# Tuya CLI keeps its credentials.  The service sandbox keeps /root read-only.
SNAPSHOT_FILE = "/var/lib/relay-tuya/snapshot.json"

EVENTS_FILE = "/var/lib/relay-tuya/events.json"
# Durable telemetry for analytics — the hot ring holds only the latest 500.
EVENTS_DB = "/var/lib/relay-tuya/events.db"
# Written by the hermes /up endpoint when the partsbox LAN daemon PUTs.
LAN_FEED_FILE = "/root/served-files/uploads/home-lan-events.json"
# Written by the hermes /up endpoint when partsbox pushes router telemetry.
ROUTER_FEED_FILE = "/root/served-files/uploads/router-stats.json"
ROUTER_EVENT_HORIZON = 48 * 3600.0  # ignore ledger rows older than this
EVENTS_CAP = 500
# QUOTA LAW (Tuya Trial Edition, shared with every hermes command): 26k API
# calls/MONTH. The LAN feed is therefore the PRIMARY source; the cloud is a
# physical-press enricher that polls ONLY devices holding unstamped LAN rows
# — usually 1-2 devices, and zero calls while the house is quiet.
POLL_INTERVAL = 300.0    # s between enrich cycles while demand is live
LAN_WAKE_DELAY = 15.0    # let the cloud log land before the enrich fetch
DEMAND_WINDOW = 300.0    # cloud-poll only if /events was hit in the last 5 min
OVERLAP_S = 90.0         # re-fetch overlap; dedup absorbs replays (ts skew is real)
BACKFILL_CAP = 600.0     # after idle, never reach further back than 10 min
STAMP_HORIZON = 1800.0   # stop chasing a stamp for LAN rows older than this
PAIR_WINDOW_S = 20.0     # type7 with no type5 echo within this = physical press
LAN_MATCH_S = 30.0       # cloud report within this of an unstamped LAN row = same event
LAN_SCAN_INTERVAL = 1.0  # how often the LAN feed file is stat'ed
# The correlation buffer must outlive the widest fetch window (BACKFILL_CAP +
# OVERLAP_S), or a report judged late looks like a wall press: its command
# echo would already be pruned. Learned the hard way on the first live toggle.
CMD_BUFFER_S = 900.0
LAN_STALE_S = 300.0      # LAN records older than this are retried-PUT replays

# --- 2026-09-02 upgrades: LAN-first commands via the partsbox reverse tunnel
# (ssh alias partsbox-lan -> 127.0.0.1:2223), scene trigger endpoint, and
# sensor devices added to the demand-gated cloud enrichment.
# Fallback only: homectl status --json reports its own target map (from the
# key file), which follows re-pairs. 2026-11-28: parking is "Garden"; "Outside"
# is a new single-gang module.
LAN_SWITCH_TARGETS = {
    "000000000000000000000f:switch_1": "kitchen",
    "000000000000000000000f:switch_2": "livingroom",
    "0000000000000000000019:switch_1": "bedroom",
    "0000000000000000000011:switch_1": "abovebed",
    "000000000000000000000c:switch_1": "laundry",
    "000000000000000000000c:switch_2": "bathroom",
    "0000000000000000000017:switch_1": "garden",
    "0000000000000000000013:switch_1": "outside",
}
WIFI_CURTAIN_ID = "0000000000000000000010"
# The kitchen curtain is a zigbee 2-gang with open/close semantics: homectl
# drives it with `curtain open|close|stop`, not as a switch. It was on the
# cloud path until the cloud went, and would otherwise have no route at all.
KITCHEN_CURTAIN_ID = "0000000000000000000015"
SENSOR_CATS = {"mcs", "pir", "wxkg"}   # enriched from cloud logs while watched

# The Tuya cloud is a liability, not a dependency: its IoT Core trial quota is
# exhausted, so every call fails, the inventory never refreshes and the log
# fills with quota errors. The LAN knows the switches and the curtains; the
# persisted inventory supplies their names. Set TUYA_CLOUD=0 to stop asking.
CLOUD = os.environ.get("TUYA_CLOUD", "1") != "0"

_cache_lock = threading.Lock()
_shadow_cache = {}  # device_id -> (timestamp, dict)
_snapshot_lock = threading.Lock()
_snapshot_cache = None  # (timestamp, devices)
_snapshot_refreshing = False

_events_lock = threading.Lock()
_events = []             # ring, ascending id
_last_event_id = 0
_seen = {}               # (source, deviceId, code, ts_ms, kind) -> ingest time
_cmd_buffer = {}         # deviceId -> [(ts_s, code)] recent type-5 commands
_last_demand = 0.0
_last_cycle_end = 0.0
_poll_wake = threading.Event()

_tuya_lock = threading.Lock()
_tuya_mod = None
_tuya_api = None
_ir_bridge = IrBridge()
_tv_bridge = TvBridge()


def run_tuya(args, timeout=30):
    try:
        proc = subprocess.run([TUYA] + args, capture_output=True, text=True, timeout=timeout)
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired:
        return 124, "", f"tuya {' '.join(args)} timed out"


def list_devices():
    if not CLOUD:
        return []
    code, out, _ = run_tuya(["devices"])
    if code != 0:
        return []
    devices = []
    pattern = re.compile(r"^\s*([a-z0-9]{20,25})\s+\[\s*(ONLINE|OFFLINE)\s*[^\]]*\]\s+(.+?)\s+room=\S+\s+cat=(\S+)\s+\([^)]*\)\s*$", re.IGNORECASE)
    for line in out.splitlines():
        match = pattern.match(line)
        if not match:
            continue
        devices.append({
            "id": match.group(1),
            "online": match.group(2).upper() == "ONLINE",
            "name": match.group(3).strip(),
            "category": match.group(4),
        })
    return devices


def shadow(device_id, force=False):
    if not CLOUD:
        # A fresh LAN read (the verify read after a command), never the cache.
        read, hub_error = lan_read(sensors=False)
        row = (read.get("devices") or {}).get(device_id) if not hub_error else None
        if row and row.get("state") == "ok" and row.get("status"):
            return row["status"]
        if hub_error:
            reason = "hub_unreachable"
        elif row:
            reason = HOMECTL_REASONS.get(row.get("state"), "device_offline")
        elif (read.get("gateway") or {}).get("state") not in (None, "ok") and (
                node_of_id(device_id) or device_id in {k.split(":")[0] for k in LAN_SWITCH_TARGETS}):
            reason = HOMECTL_REASONS.get(read["gateway"]["state"], "gateway_unreachable")
        else:
            reason = "no_lan_route"
        return {"error": REASON_TEXT.get(reason, "unknown to the LAN"), "reason": reason}
    now = time.monotonic()
    with _cache_lock:
        cached = _shadow_cache.get(device_id)
        if cached and not force and now - cached[0] < CACHE_TTL:
            return cached[1]
    # A cloud timeout is represented in the snapshot instead of blocking every
    # request behind this one device.
    code, out, err = run_tuya(["status", device_id], timeout=12)
    if code != 0:
        return {"error": err.strip() or "status failed"}
    status = {}
    for line in out.splitlines():
        if ":" not in line:
            continue
        key, _, value = line.strip().partition(":")
        key = key.strip()
        value = value.strip()
        if value.startswith('"') and value.endswith('"'):
            value = value[1:-1]
        if value in ("true", "false"):
            value = value == "true"
        else:
            try:
                value = int(value)
            except ValueError:
                pass
        status[key] = value
    with _cache_lock:
        _shadow_cache[device_id] = (now, status)
    return status


def power_state(status):
    """Conservative readable power summary; unknown beats a guessed state."""

    def is_power_code(key):
        if key in ("switch", "switch_led", "power"):
            return True
        if not key.startswith("switch_"):
            return False
        return key not in {
            "switch_backlight", "switch_inching", "switch_type",
            "switch_mode1", "switch_mode2", "switch_mode3",
        }

    switches = [
        value for key, value in status.items()
        if is_power_code(key)
        and isinstance(value, bool)
    ]

    if not switches and isinstance(status.get("power"), (int, float)):
        return "on" if status["power"] != 0 else "off"
    if any(switches):
        return "on"
    if switches:
        return "off"
    return "unknown"


def build_snapshot():
    """Bounded read-only inventory for humans and the Relay chat helper."""
    if not CLOUD:
        # The inventory is what the house IS; the LAN only knows how to read
        # part of it. Keep the whole list -- names, categories and ids are worth
        # keeping even for a device this bridge cannot read -- and say per row
        # why it is not live. (Persisting only the readable ones destroys the
        # names of everything else; learned that the hard way.)
        with _snapshot_lock:
            previous = _snapshot_cache or load_snapshot()
        rows, _summary = build_lan_snapshot(previous[1] if previous else [])
        return rows
    devices = list_devices()   # [] whenever the cloud is off; the LAN carries on
    with ThreadPoolExecutor(max_workers=2) as pool:
        switches = pool.submit(lan_switch_status)
        curtains = pool.submit(subprocess.run, ['ssh', 'partsbox-lan', '/home/example/.venvs/tuya/bin/python', '/home/example/bin/curtain-status.py'], capture_output=True, text=True, timeout=12)
        lan_status = switches.result()
        try:
            result = curtains.result()
            extra = json.loads(result.stdout) if result.returncode == 0 else {}
            if isinstance(extra, dict):
                lan_status.update({k:v for k,v in extra.items() if isinstance(v,dict) and v})
        except (subprocess.TimeoutExpired, OSError, ValueError):
            pass
    if not devices and lan_status:
        # Cloud quota must not hide live LAN readings. Reuse inventory names,
        # never its old states: unverified rows explicitly become unavailable.
        with _snapshot_lock:
            previous = _snapshot_cache or load_snapshot()
        return [
            {**device,
             "online": device["id"] in lan_status,
             "status": lan_status.get(device["id"], {}),
             "power": power_state(lan_status[device["id"]]) if device["id"] in lan_status else "unknown",
             "source": "lan" if device["id"] in lan_status else "unavailable"}
            for device in (previous[1] if previous else [])
        ]

    def status_for(device):
        if device["id"] in lan_status:
            return lan_status[device["id"]]
        return shadow(device["id"])

    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="tuya-shadow") as pool:
        statuses = list(pool.map(status_for, devices))
    return [
        {
            **device,
            "status": status,
            # Offline shadows may be stale. Do not present their last state as
            # an actionable live power state.
            "power": power_state(status) if device["online"] else "unknown",
        }
        for device, status in zip(devices, statuses)
    ]


def load_snapshot():
    try:
        with open(SNAPSHOT_FILE) as handle:
            payload = json.load(handle)
        devices = payload.get("devices")
        observed_at = float(payload.get("observed_at", 0))
        if isinstance(devices, list) and observed_at > 0:
            return observed_at, devices
    except (OSError, ValueError, TypeError):
        pass
    return None


def persist_snapshot(observed_at, devices):
    try:
        os.makedirs(os.path.dirname(SNAPSHOT_FILE), exist_ok=True)
        temporary = SNAPSHOT_FILE + ".new"
        with open(temporary, "w") as handle:
            json.dump({"observed_at": observed_at, "devices": devices}, handle)
        os.replace(temporary, SNAPSHOT_FILE)
    except OSError:
        # A cache miss must never turn a successful read into a dropped HTTP
        # response. The in-process cache still makes subsequent requests fast.
        pass


def refresh_snapshot():
    """Refresh off the request path, retaining the last good snapshot."""
    global _snapshot_cache, _snapshot_refreshing
    try:
        now = time.time()
        devices = build_snapshot()
        with _snapshot_lock:
            previous = _snapshot_cache
            # A transient CLI/network failure produces an empty inventory. It
            # must not erase a useful last-known snapshot during refresh.
            should_replace = bool(devices) or previous is None
            if should_replace:
                _snapshot_cache = (now, devices)
        if should_replace:
            persist_snapshot(now, devices)
    finally:
        with _snapshot_lock:
            _snapshot_refreshing = False


def schedule_snapshot_refresh():
    global _snapshot_cache, _snapshot_refreshing
    with _snapshot_lock:
        if _snapshot_cache is None:
            _snapshot_cache = load_snapshot()
        if not _snapshot_refreshing:
            _snapshot_refreshing = True
            threading.Thread(
                target=refresh_snapshot,
                name="tuya-snapshot-refresh",
                daemon=True,
            ).start()
        return _snapshot_cache


def lan_homectl(args, timeout=20):
    """One homectl call over the partsbox reverse tunnel (ssh multiplexed).

    A live `homectl status` measures ~5.4 s, and the snapshot refresh runs it
    alongside a second ssh for the curtains. At an 8 s cap the two collided
    often enough to return an empty inventory -- which, with the cloud gone,
    is the difference between a working house and a blank one.
    """
    try:
        proc = subprocess.run(
            ["ssh", "partsbox-lan", "bin/homectl"] + [str(a) for a in args],
            capture_output=True, text=True, timeout=timeout)
        return proc.returncode == 0 or (args == ["status"] and bool(proc.stdout)), (proc.stdout or proc.stderr).strip()
    except subprocess.TimeoutExpired as exc:
        # One offline switch must not discard earlier successful read-only rows.
        if args == ["status"] and exc.stdout:
            out = exc.stdout.decode() if isinstance(exc.stdout, bytes) else exc.stdout
            return True, out.strip()
        return False, "lan unreachable"
    except OSError:
        return False, "lan unreachable"


def record_command(device_id, code):
    """Remember a write this bridge issued.

    The cloud used to answer "was that a hand on the wall, or us?" with a type-5
    command echo. We are the ones sending the LAN commands now, so our own
    record answers it just as well -- and without spending quota on it.
    """
    now = time.time()
    with _events_lock:
        buffer = _cmd_buffer.setdefault(device_id, [])
        buffer.append((now, code))
        cutoff = now - CMD_BUFFER_S
        _cmd_buffer[device_id] = [entry for entry in buffer if entry[0] >= cutoff]


def judge_physical(device_id, code, ts_ms):
    """True when nothing this bridge sent explains the change.

    Caller holds _events_lock: the command buffer is guarded by it, and this is
    called from the ingest path which already holds it.
    """
    ts = ts_ms / 1000.0
    for cts, ccode in _cmd_buffer.get(device_id, []):
        if ccode == code and abs(ts - cts) <= PAIR_WINDOW_S:
            return False
    return True


_last_lan_error = threading.local()


def lan_command_rc(args, timeout=20):
    """(returncode, output) of one homectl call; 255 when the hub is unreachable."""
    try:
        proc = subprocess.run(["ssh", "partsbox-lan", "bin/homectl"] + [str(a) for a in args],
                              capture_output=True, text=True, timeout=timeout)
        return proc.returncode, (proc.stdout or proc.stderr).strip()
    except (subprocess.TimeoutExpired, OSError):
        return 255, "lan unreachable"


def lan_write(device_id, code, args):
    rc, _out = lan_command_rc(args)
    if rc == 0:
        record_command(device_id, code)
        return True
    _last_lan_error.reason = EXIT_REASONS.get(rc, "device_offline")
    return None


def try_lan_command(device_id, code, value):
    """LAN-first route for mapped switch/curtain commands. True = handled,
    None = no route or LAN down (the reason is in _last_lan_error.reason)."""
    _last_lan_error.reason = None
    node = node_of_id(device_id)
    if device_id == KITCHEN_CURTAIN_ID or node == KITCHEN_CURTAIN_NODE:
        if code == "control" and value in ("open", "close", "stop"):
            return lan_write(device_id, code, ["curtain", str(value)])
        # v1 clients toggle the two relays: map them onto the interlocked
        # motor actions so both relays can never be on together.
        if code in ("switch_1", "switch_2") and isinstance(value, bool):
            action = ("close" if code == "switch_1" else "open") if value else "stop"
            return lan_write(device_id, code, ["curtain", action])
        return None
    if device_id == WIFI_CURTAIN_ID or category_of_id(device_id) == "clkg":
        if code == "control" and value in ("open", "close", "stop"):
            return lan_write(device_id, code, ["curtain2", str(value)])
        if code == "percent_control" and isinstance(value, (int, float)) and not isinstance(value, bool):
            return lan_write(device_id, code, ["curtain2", "pct", str(int(value))])
        return None
    target = lan_routes(device_id, node).get(code)
    if target and isinstance(value, bool):
        return lan_write(device_id, code, [("on" if value else "off"), target])
    return None


LAN_DEVICE_CODES = {}
for _k, _t in LAN_SWITCH_TARGETS.items():
    _d, _c = _k.split(":")
    LAN_DEVICE_CODES.setdefault(_d, []).append((_c, _t))

# Everything the LAN can DRIVE, whether or not it answers right now. A switch
# that is briefly unreachable is still a device worth a tile -- it can come
# back -- while a sensor has no LAN route and never will.
LAN_ADDRESSABLE = set(LAN_DEVICE_CODES) | {WIFI_CURTAIN_ID, KITCHEN_CURTAIN_ID}

# IR is driven by partsbox's own blaster (`irctl`), which knows nothing of the
# cloud either. A device appears only once a key has actually been learned for
# its remote: an IR tile with no codes is the dead rectangle we just removed.
IR_REMOTES = {
    "000000000000000000000b": "audio",   # Audio        (infrared_amp)
    "000000000000000000001a": "tv",      # TV samsung   (infrared_tv)
    "0000000000000000000016": "ac",      # Air living room (infrared_ac)
    "0000000000000000000012": "ir2",     # zigbee IR 2
}
LAN_ADDRESSABLE |= set(IR_REMOTES)

def ir_keys():
    """Stored, decoded keys from the configured local IR backend.

    The helper supports the existing Zigbee gateway as well as an optional
    ESP32/Broadlink blaster. Its inventory never transmits an IR command.
    """
    return {IR_REMOTES[row["id"]]: row["keys"]
            for row in _ir_bridge.snapshot()["remotes"]
            if row["id"] in IR_REMOTES and row["available"]}


# The living-room AC: KELON 48-bit IR through partsbox `acctl` (power is a
# toggle, so acctl remembers state; nothing reads it back from the unit).
AC_DEVICE_ID = "0000000000000000000016"
AC_MODES = ("cool", "heat", "dry", "fan", "smart")
AC_FANS = ("auto", "low", "med", "high")
_ac_lock = threading.Lock()


def acctl(args, timeout=25):
    """(ok, stdout-or-error) of one partsbox `acctl` call over the tunnel."""
    try:
        proc = subprocess.run(["ssh", "-o", "ConnectTimeout=8", "-o", "BatchMode=yes",
                               "partsbox-lan", "bin/acctl"] + list(args),
                              capture_output=True, text=True, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError) as exc:
        return False, "AC helper unreachable: %s" % exc
    if proc.returncode != 0:
        return False, (proc.stdout or proc.stderr or "acctl failed").strip()[:200]
    return True, proc.stdout.strip()


def ac_state():
    ok, out = acctl(["status", "--json"])
    if not ok:
        return None, out
    try:
        state = json.loads(out)
    except ValueError:
        return None, "AC helper returned no state"
    updated_at = ac_updated_at(state.get("updated"))
    age = max(0, time.time() - updated_at / 1000) if updated_at else None
    stale = age is None or age > AC_STALE_S
    return {"device_id": AC_DEVICE_ID, "name": "Air living room", "power": state.get("power"),
            "mode": state.get("mode"), "temp": state.get("temp"), "fan": state.get("fan"),
            "updated": state.get("updated"), "timers": state.get("timers", []),
            "readback": False, "updatedAt": updated_at, "ageS": int(age) if age is not None else None,
            "stale": stale,
            "staleReason": (f"Remembered state from {ac_day(updated_at)} — the AC can't report its real state"
                            if stale and updated_at else ("No record of when this was set" if stale else None))}, None


def ac_updated_at(value):
    """acctl writes a naive local time (partsbox, Asia/Jerusalem) -> epoch ms."""
    import datetime
    import zoneinfo
    try:
        stamp = datetime.datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=zoneinfo.ZoneInfo(LOCAL_ZONE))
    return int(stamp.timestamp() * 1000)


def ac_day(epoch_ms):
    import datetime
    import zoneinfo
    stamp = datetime.datetime.fromtimestamp(epoch_ms / 1000, zoneinfo.ZoneInfo(LOCAL_ZONE))
    return f"{stamp:%b} {stamp.day}"


def ac_args(request):
    """acctl argv for a validated request, or None."""
    action = request.get("action")
    state = []
    temp = request.get("temp")
    if temp is not None:
        if not isinstance(temp, int) or isinstance(temp, bool) or not 16 <= temp <= 30:
            return None
        state.append(str(temp))
    for key, allowed in (("mode", AC_MODES), ("fan", AC_FANS)):
        value = request.get(key)
        if value is not None:
            if value not in allowed:
                return None
            state.append(value)
    if action in ("on", "set"):
        return [action] + state
    if action in ("off", "toggle") and not state:
        return [action]
    if action == "sync" and request.get("power") in ("on", "off") and not state:
        return ["sync", request["power"]]
    if action == "timer":
        what = request.get("timer")
        if what == "cancel":
            return ["timer", "cancel"]
        minutes = request.get("minutes")
        if what in ("on", "off") and isinstance(minutes, int) and not isinstance(minutes, bool) \
                and 1 <= minutes <= 24 * 60:
            return ["timer", what, "%dm" % minutes] + (state if what == "on" else [])
    return None


def lan_switch_status():
    """{device_id: {switch_N: bool}} for every mapped device via ONE homectl
    call — zero cloud quota, and the authoritative state even mid cloud flap."""
    ok, out = lan_homectl(["status"])
    if not ok:
        return {}
    states = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1].lower() in ("on", "off"):
            states[parts[0]] = parts[1].lower() == "on"
    result = {}
    for dev, pairs in LAN_DEVICE_CODES.items():
        codes = {code: states[target] for code, target in pairs
                 if states.get(target) is not None}
        if codes:
            result[dev] = codes
    return result


# ------------------------------------------------------- LAN snapshot v2
# 2026-11-28 (devices lane). One `homectl status --json` read replaces the text
# status + curtain-status pair and carries a reason per device. The inventory is
# the fresh Smart Life list written by tuya-rekey when present, and the partsbox
# watcher's upload says whether its push sessions are alive. Rows gain kind /
# availability / reason / controls / gangs / lastKnown (docs/ops/DEVICES-API.md).
# The same homectl text output used to read "nothing" for a key that the house
# rejects, an unplugged gateway and an unreachable hub alike.

INVENTORY_FILE = "/var/lib/relay-tuya/inventory.json"   # tuya-rekey: fresh list, no keys
LAN_HEALTH_FILE = "/var/lib/relay-tuya/lan-health.json"
HOMECTL_JSON_TIMEOUT = 45
LAN_SCAN_SECONDS = 10         # partsbox rescans a moved device for at most this long
FEED_LIVE_S = 180.0           # watcher heartbeat younger than this + a listening gateway = live feed
SENSOR_STALE_S = 48 * 3600.0
AC_STALE_S = 12 * 3600.0
LOCAL_ZONE = "Asia/Jerusalem"

KIND_BY_CATEGORY = {"kg": "switch", "tdq": "switch", "dlq": "switch", "cz": "switch", "pc": "switch",
                    "clkg": "curtain", "cl": "curtain", "mcs": "door_sensor", "pir": "motion_sensor",
                    "wxkg": "scene_button", "wg2": "gateway"}
# Zigbee node ids (radio MACs) survive a re-pair; device ids may not.
NODE_OF = {
    "000000000000000000000f": "0000000000000009", "0000000000000000000019": "0000000000000004",
    "0000000000000000000011": "0000000000000003", "000000000000000000000c": "0000000000000008",
    "0000000000000000000017": "0000000000000007", "0000000000000000000013": "0000000000000005",
    KITCHEN_CURTAIN_ID: "0000000000000006", "000000000000000000000d": "0000000000000001",
    "0000000000000000000014": "0000000000000002", "0000000000000000000018": "000000000000000a",
    "0000000000000000000012": "000000000000001b",
}
KITCHEN_CURTAIN_NODE = "0000000000000006"
# The owner's room names for multi-gang modules (homectl targets). A one-gang
# module is labelled with its own display name.
GANG_LABELS = {
    "0000000000000009": {"switch_1": "Kitchen", "switch_2": "Living room"},
    "0000000000000008": {"switch_1": "Laundry", "switch_2": "Bathroom"},
}
NODE_TARGETS = {   # node -> {code: homectl target}; fallback when homectl's own map is unknown
    "0000000000000009": {"switch_1": "kitchen", "switch_2": "livingroom"},
    "0000000000000004": {"switch_1": "bedroom"}, "0000000000000003": {"switch_1": "abovebed"},
    "0000000000000008": {"switch_1": "laundry", "switch_2": "bathroom"},
    "0000000000000007": {"switch_1": "garden"},
    "0000000000000005": {"switch_1": "outside"},
}
# Product-default names the owner never chose; the original stays in tuyaName.
PRODUCT_DEFAULT_NAMES = {"1ch zigbee switch module", "1 curtain switch 2.4g", "1 curtain switch wifi",
                         "switch of scene", "zigbee switch module"}
NODE_DISPLAY = {"0000000000000007": "Garden"}
# IR remotes are our blaster's codes, keyed by their historical ids (the /ir
# route and both clients use those). A re-pair can give the Tuya side new ids
# (the AC did on 11-28), so the fresh list is matched by category too.
CATEGORY_REMOTES = {"infrared_amplifier": "audio", "infrared_tv": "tv", "infrared_ac": "ac", "wnykq": "ir2"}
IR_DEFAULT_ROWS = {"audio": ("Audio", "infrared_amplifier"), "tv": ("TV samsung", "infrared_tv"),
                   "ac": ("Air living room", "infrared_ac"), "ir2": ("zigbee IR 2", "wnykq")}
KIND_DISPLAY = {"curtain": "Curtain 2", "scene_button": "Scene button", "gateway": "Zigbee gateway"}
SENSOR_CODES = {
    "mcs": {"switch": "doorcontact_state", "doorcontact_state": "doorcontact_state",
            "battery": "battery_percentage", "battery_percentage": "battery_percentage"},
    "pir": {"pir": "pir", "battery_percentage": "battery_percentage", "temper_alarm": "temper_alarm"},
    "wxkg": {"switch_mode1": "switch_mode1", "switch_mode2": "switch_mode2",
             "switch_mode3": "switch_mode3", "battery_percentage": "battery_percentage"},
}
HOMECTL_REASONS = {"key_rejected": "key_rejected", "gateway_unreachable": "gateway_unreachable",
                   "not_found": "not_found", "device_offline": "device_offline", "error": "device_offline",
                   "config_missing": "config_missing", "busy": "busy"}
REASON_RANK = ["hub_unreachable", "config_missing", "key_rejected", "gateway_unreachable", "not_found",
               "device_offline", "busy", "feed_down", "no_lan_route", "stale"]
REASON_TEXT = {
    "hub_unreachable": "Home hub unreachable — Tiller can't reach the house right now.",
    "gateway_unreachable": "The Smart Life gateway isn't answering on the home network.",
    "key_rejected": "Re-pair detected — Tiller needs the new Smart Life keys (re-key).",
    "device_offline": "The gateway can't reach this device (power, range or battery).",
    "not_found": "This Wi-Fi device isn't on the home network.",
    "feed_down": "Live sensor feed is down — showing the last known state.",
    "busy": "The device is busy with another local connection — retrying.",
    "config_missing": "Tiller has no local key for this device yet (re-key).",
    "no_lan_route": "No local control path for this device.",
    "stale": "Data is old.",
}
EXIT_REASONS = {3: "key_rejected", 4: "gateway_unreachable", 5: "device_offline", 255: "hub_unreachable"}

_values_lock = threading.Lock()
_last_values = {}      # device_id -> {code: (value, ts_ms)}: live reads, the event feed, the telemetry DB
_lan_targets = {}      # (device_id, code) -> homectl target, from the last JSON read
_lan_summary = None    # house-level health for /snapshot
_lan_health = {"state": None, "reason": None, "last_ok_at": None}


def note_values(device_id, status, ts_ms):
    if not isinstance(status, dict):
        return
    with _values_lock:
        slot = _last_values.setdefault(device_id, {})
        for code, value in status.items():
            if not str(code).startswith("dp_") and ts_ms >= slot.get(code, (None, 0))[1]:
                slot[code] = (value, ts_ms)


def load_last_values():
    """Seed last-known values from the telemetry DB (the newest report per code)."""
    try:
        db = telemetry_db()
        with _db_lock:
            rows = db.execute(
                "SELECT device_id, code, value, MAX(ts) FROM events WHERE kind = 'report'"
                " AND source IN ('lan', 'mqtt', 'cloud') GROUP BY device_id, code").fetchall()
    except sqlite3.Error:
        return
    for device_id, code, value, ts in rows:
        try:
            note_values(device_id, {code: json.loads(value) if value else None}, int(ts))
        except (ValueError, TypeError):
            continue
    try:
        with open(LAN_HEALTH_FILE) as handle:
            saved = json.load(handle)
        _lan_health["last_ok_at"] = saved.get("last_ok_at")
    except (OSError, ValueError):
        pass
    if not _lan_health["last_ok_at"]:
        # Never recorded: the newest LAN report is the last time the house answered.
        lan = [ts for device_id, codes in _last_values.items() for _v, ts in codes.values()]
        _lan_health["last_ok_at"] = max(lan) if lan else None


def last_known(device_id, codes=None):
    with _values_lock:
        slot = dict(_last_values.get(device_id, {}))
    if codes is not None:
        slot = {code: entry for code, entry in slot.items() if code in codes}
    if not slot:
        return None, None
    at = max(ts for _value, ts in slot.values())
    return {code: value for code, (value, _ts) in slot.items()}, at


_inventory_cache = (None, None)


def load_inventory():
    """The fresh Smart Life device list (tuya-rekey), or None. Cached by mtime."""
    global _inventory_cache
    try:
        mtime = os.stat(INVENTORY_FILE).st_mtime
        if _inventory_cache[0] == mtime:
            return _inventory_cache[1]
        with open(INVENTORY_FILE) as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    rows = data.get("devices") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return None
    rows = [row for row in rows if isinstance(row, dict) and re.fullmatch(r"[a-z0-9]{20,25}", str(row.get("id", "")))]
    _inventory_cache = (mtime, rows)
    return rows


def _inventory_row(device_id):
    for row in load_inventory() or []:
        if row["id"] == device_id:
            return row
    return {}


def node_of_id(device_id):
    """Zigbee node of a device id: the fresh inventory first (ids can change on a re-pair)."""
    return _inventory_row(device_id).get("node_id") or NODE_OF.get(device_id)


def category_of_id(device_id):
    return _inventory_row(device_id).get("category")


def read_feed(now=None):
    """Health of the partsbox push feed, from its latest upload."""
    now = time.time() if now is None else now
    try:
        with open(LAN_FEED_FILE) as handle:
            payload = json.load(handle)
    except (OSError, ValueError):
        return {"state": "unknown", "heartbeatAt": None, "lastEventAt": None, "gateway": None}
    heartbeat = payload.get("heartbeat_at")
    sessions = payload.get("sessions") if isinstance(payload.get("sessions"), dict) else {}
    gateway = (sessions.get("gateway") or {}).get("state")
    fresh = isinstance(heartbeat, (int, float)) and now - heartbeat / 1000.0 < FEED_LIVE_S
    state = "live" if fresh and gateway == "listening" else ("down" if isinstance(heartbeat, (int, float)) else "unknown")
    return {"state": state, "heartbeatAt": heartbeat, "lastEventAt": payload.get("last_observed_at"),
            "gateway": gateway, "curtain2": (sessions.get("curtain2") or {}).get("state")}


def lan_status_json(sensors=True):
    """(read, hub_error). hub_error: None, "hub_unreachable", or "homectl_legacy"."""
    command = ["ssh", "partsbox-lan", f"TILLER_LAN_SCAN_SECONDS={LAN_SCAN_SECONDS}", "bin/homectl", "status", "--json"]
    if not sensors:
        command.append("--no-sensors")
    try:
        proc = subprocess.run(command, capture_output=True, text=True, timeout=HOMECTL_JSON_TIMEOUT)
    except (subprocess.TimeoutExpired, OSError):
        return None, "hub_unreachable"
    if proc.returncode == 255:      # ssh itself: tunnel down, partsbox off
        return None, "hub_unreachable"
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        return None, "homectl_legacy"
    if not isinstance(data, dict) or not isinstance(data.get("devices"), dict):
        return None, "homectl_legacy"
    return data, None


def legacy_read():
    """The pre-11-28 partsbox (text status + curtain-status) in the JSON shape."""
    switches = lan_switch_status()
    devices = {device_id: {"state": "ok", "status": codes, "via": "gateway"} for device_id, codes in switches.items()}
    try:
        result = subprocess.run(["ssh", "partsbox-lan", "/home/example/.venvs/tuya/bin/python",
                                 "/home/example/bin/curtain-status.py"], capture_output=True, text=True, timeout=12)
        extra = json.loads(result.stdout) if result.returncode == 0 else {}
        for device_id, codes in (extra.items() if isinstance(extra, dict) else []):
            if isinstance(codes, dict) and codes:
                devices[device_id] = {"state": "ok", "status": codes, "via": "direct"}
    except (subprocess.TimeoutExpired, OSError, ValueError):
        pass
    return {"devices": devices, "targets": {}, "gateway": {"state": "ok" if switches else "unknown"},
            "legacy": True}


def lan_read(sensors=True):
    """One read of the house over the LAN. (read, hub_error)."""
    data, hub_error = lan_status_json(sensors=sensors)
    if hub_error == "homectl_legacy":
        data, hub_error = legacy_read(), None
    if not data:
        return {}, hub_error
    now_ms = int(time.time() * 1000)
    targets = {}
    for target, row in (data.get("targets") or {}).items():
        if isinstance(row, dict) and row.get("device_id") and row.get("code"):
            targets[(row["device_id"], row["code"])] = target
    if targets:
        _lan_targets.clear()
        _lan_targets.update(targets)
    for device_id, row in data["devices"].items():
        if isinstance(row, dict) and row.get("state") == "ok" and row.get("status"):
            note_values(device_id, row["status"], now_ms)
    return data, None


def node_for(device):
    node = device.get("node_id")
    return node if node else NODE_OF.get(device["id"])


def kind_of(device):
    category = str(device.get("category") or "")
    if category.startswith("infrared") or category == "wnykq":
        return "ir_remote"
    if device["id"] == KITCHEN_CURTAIN_ID or node_for(device) == KITCHEN_CURTAIN_NODE:
        return "curtain"
    return KIND_BY_CATEGORY.get(category, "unknown")


def display_name(device, kind):
    name = str(device.get("tuyaName") or device.get("name") or "").strip()
    if kind == "gateway":
        return KIND_DISPLAY["gateway"]
    if not name or name.casefold() in PRODUCT_DEFAULT_NAMES:
        return NODE_DISPLAY.get(node_for(device)) or KIND_DISPLAY.get(kind) or name or device["id"]
    return name


def lan_routes(device_id, node):
    """{code: homectl target} for a switch device."""
    routes = {code: target for (dev, code), target in _lan_targets.items() if dev == device_id}
    if not routes:
        routes = {code: target for key, target in LAN_SWITCH_TARGETS.items()
                  for dev, code in [key.split(":")] if dev == device_id}
    if not routes and node in NODE_TARGETS:
        routes = dict(NODE_TARGETS[node])
    return routes


def gangs_for(device, name, routes):
    labels = GANG_LABELS.get(node_for(device), {})
    codes = sorted(routes) if routes else []
    if len(codes) == 1:
        return [{"code": codes[0], "name": name}]
    return [{"code": code, "name": labels.get(code) or code.replace("switch_", "Switch ")} for code in codes]


def controls_for(device, kind, gangs):
    if kind == "switch":
        return [{"code": gang["code"], "type": "bool", "label": gang["name"]} for gang in gangs]
    if kind == "curtain":
        controls = [{"code": "control", "type": "enum", "values": ["open", "stop", "close"]}]
        if device["id"] == WIFI_CURTAIN_ID or device.get("category") == "clkg":
            controls.append({"code": "percent_control", "type": "percent", "min": 0, "max": 100})
        return controls
    return []


def sensor_status(category, status):
    mapping = SENSOR_CODES.get(category, {})
    return {mapping[code]: value for code, value in (status or {}).items() if code in mapping}


def device_reason(device, kind, read, hub_error, feed):
    """(reason or None, live status or None, source)."""
    if hub_error:
        return "hub_unreachable", None, "unavailable"
    rows = read.get("devices") or {}
    row = rows.get(device["id"])
    gateway_state = (read.get("gateway") or {}).get("state")
    if kind == "gateway":
        if gateway_state == "ok":
            return None, {}, "lan"
        return HOMECTL_REASONS.get(gateway_state, "gateway_unreachable" if gateway_state else "no_lan_route"), None, "unavailable"
    if kind in ("door_sensor", "motion_sensor", "scene_button"):
        if row and row.get("state") == "ok" and row.get("status"):
            return None, sensor_status(device.get("category"), row["status"]), "lan"
        if feed.get("state") == "live":
            known, _at = last_known(device["id"])
            return None, sensor_status(device.get("category"), known or {}), "lan_push"
        if gateway_state not in (None, "ok"):
            return HOMECTL_REASONS.get(gateway_state, "gateway_unreachable"), None, "unavailable"
        return "feed_down", None, "unavailable"
    if row:
        state = row.get("state")
        if state == "ok" and row.get("status"):
            return None, row["status"], "lan"
        return HOMECTL_REASONS.get(state, "device_offline"), None, "unavailable"
    if device.get("sub") or node_for(device):
        if gateway_state not in (None, "ok"):
            return HOMECTL_REASONS.get(gateway_state, "gateway_unreachable"), None, "unavailable"
    return "no_lan_route", None, "unavailable"


def availability_for(reason):
    if reason is None:
        return "online"
    return "offline" if reason in ("device_offline", "not_found") else "unknown"


def lan_row(device, read, hub_error, feed, now_ms):
    kind = kind_of(device)
    node = node_for(device)
    name = display_name(device, kind)
    reason, status, source = device_reason(device, kind, read, hub_error, feed)
    routes = lan_routes(device["id"], node) if kind == "switch" else {}
    gangs = gangs_for(device, name, routes) if kind == "switch" else []
    controls = controls_for(device, kind, gangs)
    live = reason is None and status is not None
    if kind in ("switch", "curtain") and live and not status:
        live, reason, source = False, "device_offline", "unavailable"     # never online without a reading
    known, seen = last_known(device["id"])
    if kind in ("door_sensor", "motion_sensor", "scene_button"):
        known = sensor_status(device.get("category"), known) if known else None
    elif known and kind in ("switch", "curtain"):
        known = {code: value for code, value in known.items() if code.startswith("switch") or code in (
            "control", "percent_control", "percent_state", "relay_status")} or None
    stale = not live and bool(seen)
    if live and kind in ("door_sensor", "motion_sensor", "scene_button") and source == "lan_push":
        stale = not seen or now_ms - seen > SENSOR_STALE_S * 1000
        if seen:
            known = None
    row = {
        "id": device["id"], "name": name, "tuyaName": str(device.get("tuyaName") or device.get("name") or ""),
        "category": device.get("category"), "kind": kind,
        "online": bool(live), "status": (status or {}) if live else {},
        "power": (power_state(status) if live else "unknown") if kind in ("switch", "curtain") else None,
        "source": source if live else "unavailable",
        "availability": availability_for(reason if not live else None),
        "reason": None if live else reason,
        "reasonText": None if live else REASON_TEXT.get(reason),
        "controllable": bool(live and controls),
        "controls": controls, "gangs": gangs,
        "lastSeenAt": now_ms if live and source == "lan" else seen,
        "lastKnown": None if live and source == "lan" else ({"status": known, "at": seen} if known else None),
        "stale": bool(stale),
        "gatewayId": None if kind == "gateway" or not (device.get("sub") or node) else gateway_id_of(read),
    }
    if kind == "gateway":
        gw = read.get("gateway") or {}
        row["lan"] = {"ip": gw.get("ip"), "protocol": gw.get("protocol")}
    return row


def gateway_id_of(read):
    return (read.get("gateway") or {}).get("id") or "000000000000000000000e"


def lan_summary(read, hub_error, feed, rows, now_ms):
    gw = read.get("gateway") or {}
    gw_state = "unknown" if hub_error else {"ok": "ok", "key_rejected": "key_rejected"}.get(
        gw.get("state"), "unreachable" if gw.get("state") in ("gateway_unreachable", "not_found") else "unknown")
    reasons = [row["reason"] for row in rows if row.get("reason") and row.get("kind") != "ir_remote"]
    if hub_error:
        reasons.insert(0, "hub_unreachable")
    reason = min(reasons, key=lambda r: REASON_RANK.index(r) if r in REASON_RANK else len(REASON_RANK)) if reasons else None
    if gw_state == "ok" and not hub_error:
        _lan_health["last_ok_at"] = now_ms
    state = "ok" if reason is None else ("down" if reason in ("hub_unreachable", "key_rejected",
                                                              "gateway_unreachable", "config_missing") else "degraded")
    return {"state": state, "reason": reason, "reasonText": REASON_TEXT.get(reason), "checkedAt": now_ms,
            "lastOkAt": _lan_health.get("last_ok_at"),
            "rekeyNeeded": any(r in ("key_rejected", "config_missing") for r in reasons),
            "hub": {"state": "unreachable" if hub_error else "ok"},
            "gateway": {"state": gw_state, "ip": gw.get("ip"), "protocol": gw.get("protocol")},
            "feed": {k: feed.get(k) for k in ("state", "heartbeatAt", "lastEventAt")}}


def remember_health(summary):
    """Log on change only (the old bridge logged the same warning every minute)."""
    key = (summary["state"], summary["reason"])
    if key != (_lan_health["state"], _lan_health["reason"]):
        gw = summary["gateway"]
        print(f"LAN {summary['state']}: {summary['reason'] or 'all devices answer'}"
              f" (gateway {gw.get('state')} {gw.get('ip') or ''} v{gw.get('protocol') or '?'};"
              f" feed {summary['feed'].get('state')})", flush=True)
        _lan_health["state"], _lan_health["reason"] = key
    try:
        with open(LAN_HEALTH_FILE + ".new", "w") as handle:
            json.dump({"last_ok_at": _lan_health.get("last_ok_at"), "state": summary["state"],
                       "reason": summary["reason"]}, handle)
        os.replace(LAN_HEALTH_FILE + ".new", LAN_HEALTH_FILE)
    except OSError:
        pass


def build_lan_snapshot(previous_rows):
    """(rows, summary) for the cloud-free house."""
    global _lan_summary
    read, hub_error = lan_read()
    feed = read_feed()
    now_ms = int(time.time() * 1000)
    inventory = load_inventory()
    base = inventory if inventory is not None else [
        {**row, "name": row.get("tuyaName") or row.get("name")} for row in previous_rows]
    learned = ir_keys()
    canonical = {remote: device_id for device_id, remote in IR_REMOTES.items()}
    names = {IR_REMOTES[row["id"]]: row.get("tuyaName") or row.get("name")
             for row in previous_rows if row.get("id") in IR_REMOTES}
    rows, seen, remotes = [], set(), set()

    def ir_row(remote, name, category):
        return {"id": canonical[remote], "name": name, "tuyaName": name, "category": category,
                "kind": "ir_remote", "online": True, "status": {}, "power": "unknown", "source": "ir",
                "keys": learned[remote], "availability": "online", "reason": None, "reasonText": None,
                "controllable": True, "controls": [], "gangs": [], "lastSeenAt": None,
                "lastKnown": None, "stale": False, "gatewayId": None}

    for device in base:
        if device["id"] in seen:
            continue
        seen.add(device["id"])
        remote = IR_REMOTES.get(device["id"]) or CATEGORY_REMOTES.get(str(device.get("category") or ""))
        if remote:
            # A remote with nothing learned is not a control yet; the same
            # remote never appears twice (old id + new id after a re-pair).
            if remote not in remotes and learned.get(remote):
                remotes.add(remote)
                rows.append(ir_row(remote, device.get("tuyaName") or device.get("name") or IR_DEFAULT_ROWS[remote][0],
                                   device.get("category") or IR_DEFAULT_ROWS[remote][1]))
            continue
        rows.append(lan_row(device, read, hub_error, feed, now_ms))
    # Our blaster's codes do not depend on the Smart Life account: a fresh list
    # that nests the remotes under the IR hub must not hide them.
    for remote, keys in learned.items():
        if remote in canonical and remote not in remotes and keys:
            remotes.add(remote)
            default_name, category = IR_DEFAULT_ROWS[remote]
            rows.append(ir_row(remote, names.get(remote) or default_name, category))
    summary = lan_summary(read, hub_error, feed, rows, now_ms)
    remember_health(summary)
    _lan_summary = summary
    return rows, summary


def sensor_devices():
    """Battery sensors to enrich from cloud logs while someone is watching."""
    with _snapshot_lock:
        cached = _snapshot_cache
    rows = cached[1] if cached else []
    return {d["id"] for d in rows
            if d.get("category") in SENSOR_CATS and d.get("online")}


def parse_scenes(stdout):
    scenes = []
    for line in stdout.splitlines():
        m = re.match(r"\s*([A-Za-z0-9]{10,})\s+home=(.+?)\s+\.\.\s+(.+?)\s*$", line)
        if m:
            scenes.append({"scene_id": m.group(1), "home": m.group(2).strip(),
                           "name": m.group(3).strip()})
    return scenes


def snapshot():
    """Return immediately; refresh the bounded inventory in the background."""
    global _snapshot_cache
    now = time.time()
    with _snapshot_lock:
        if _snapshot_cache is None:
            _snapshot_cache = load_snapshot()
        cached = _snapshot_cache
    if cached is None:
        schedule_snapshot_refresh()
        # The inventory becomes available on the next request; do not make a
        # first chat wait behind potentially slow cloud calls.
        return [], now, True
    observed_at, devices = cached
    if now - observed_at >= SNAPSHOT_TTL:
        schedule_snapshot_refresh()
    if not CLOUD and devices and not all("kind" in d for d in devices):
        # A snapshot persisted before 11-28 carries no reasons: show only what
        # the LAN can drive until the first v2 refresh (seconds after start).
        devices = [d for d in devices if d.get("id") in LAN_ADDRESSABLE]
    return devices, observed_at, True


# ------------------------------------------------------------------ events

def tuya_api():
    """The CLI imported as a module (home-occupancy's pattern) — one OpenAPI.

    The CLI die()s (SystemExit) on config/auth trouble; in these daemon
    threads that must never escape, so callers get None and try next cycle.
    """
    global _tuya_mod, _tuya_api
    with _tuya_lock:
        if _tuya_api is not None:
            return _tuya_mod, _tuya_api
        try:
            loader = importlib.machinery.SourceFileLoader("tuya_cli", TUYA)
            spec = importlib.util.spec_from_file_location("tuya_cli", TUYA, loader=loader)
            mod = importlib.util.module_from_spec(spec)
            loader.exec_module(mod)
            api = mod.OpenAPI()
            _tuya_mod, _tuya_api = mod, api
            return mod, api
        except BaseException:
            return None, None


def _valnorm(value):
    return str(value).strip().lower()


def _event_key(device_id, code, ts_ms, value, kind):
    # kind is part of the key: a command and its device report land in the
    # same second with the same value, and clients upsert by key.
    return f"{device_id}:{code}:{ts_ms // 1000}:{_valnorm(value)[:16]}:{kind}"


# --------------------------------------------------------------- telemetry db

_db_lock = threading.Lock()
_db = None


def telemetry_db():
    global _db
    with _db_lock:
        if _db is None:
            os.makedirs(os.path.dirname(EVENTS_DB), exist_ok=True)
            _db = sqlite3.connect(EVENTS_DB, check_same_thread=False)
            _db.execute("PRAGMA journal_mode=WAL")
            _db.execute(
                "CREATE TABLE IF NOT EXISTS events("
                "id INTEGER PRIMARY KEY, ts INTEGER, device_id TEXT, name TEXT,"
                "code TEXT, value TEXT, kind TEXT, physical INTEGER, source TEXT,"
                "key TEXT UNIQUE)"
            )
            _db.execute("CREATE INDEX IF NOT EXISTS idx_ev ON events(device_id, code, ts)")
            _db.commit()
        return _db


def telemetry_record(event):
    """Insert or (on a physical stamp) update the durable copy. Never raises."""
    try:
        db = telemetry_db()
        physical = event.get("physical")
        with _db_lock:
            db.execute(
                "INSERT INTO events(id, ts, device_id, name, code, value, kind, physical, source, key)"
                " VALUES(?,?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(key) DO UPDATE SET physical=excluded.physical, id=excluded.id",
                (event["id"], event["ts"], event["deviceId"], event["name"],
                 event["code"], json.dumps(event.get("value")), event["kind"],
                 None if physical is None else int(bool(physical)),
                 event["source"], event["key"]),
            )
            db.commit()
    except sqlite3.Error:
        pass


def telemetry_history(hours, device_id=None, limit=2000):
    try:
        db = telemetry_db()
        since_ms = int((time.time() - hours * 3600) * 1000)
        query = ("SELECT ts, device_id, name, code, value, kind, physical, source FROM events"
                 " WHERE ts >= ? AND kind != 'meta'")
        args = [since_ms]
        if device_id:
            query += " AND device_id = ?"
            args.append(device_id)
        query += " ORDER BY ts DESC LIMIT ?"
        args.append(max(1, min(int(limit), 10000)))
        with _db_lock:
            rows = db.execute(query, args).fetchall()
        return [
            {"ts": ts, "deviceId": dev, "name": name, "code": code,
             "value": json.loads(value) if value else None, "kind": kind,
             "physical": None if physical is None else bool(physical), "source": source}
            for ts, dev, name, code, value, kind, physical, source in rows
        ]
    except (sqlite3.Error, ValueError):
        return []


def telemetry_stats(days):
    """Aggregates for the AI insights prompt — compute here, reason in the model."""
    try:
        db = telemetry_db()
        now = time.time()
        since_ms = int((now - days * 86400) * 1000)
        with _db_lock:
            rows = db.execute(
                "SELECT ts, device_id, name, code, value, kind, physical FROM events"
                " WHERE ts >= ? AND kind = 'report' ORDER BY ts ASC", (since_ms,),
            ).fetchall()
        devices = {}
        pair_window = []
        for ts, dev, name, code, value, kind, physical in rows:
            try:
                val = json.loads(value) if value else None
            except ValueError:
                val = value
            if not isinstance(val, bool) and _valnorm(val) not in ("true", "false"):
                continue
            is_on = val is True or _valnorm(val) == "true"
            slot = devices.setdefault((dev, code), {
                "deviceId": dev, "name": name, "code": code, "turnOns": 0,
                "physicalOns": 0, "onSeconds": 0.0, "hourHistogram": [0] * 24,
                "_on_since": None,
            })
            if is_on:
                slot["turnOns"] += 1
                if physical:
                    slot["physicalOns"] += 1
                hour = time.localtime(ts / 1000).tm_hour
                slot["hourHistogram"][hour] += 1
                if slot["_on_since"] is None:
                    slot["_on_since"] = ts / 1000
                pair_window.append((ts / 1000, f"{name}[{code}]"))
            elif slot["_on_since"] is not None:
                slot["onSeconds"] += ts / 1000 - slot["_on_since"]
                slot["_on_since"] = None
        pairs = {}
        for index, (ts, label) in enumerate(pair_window):
            for ts2, label2 in pair_window[index + 1:]:
                if ts2 - ts > 120:
                    break
                if label2 != label:
                    pair = " + ".join(sorted((label, label2)))
                    pairs[pair] = pairs.get(pair, 0) + 1
        out = []
        for slot in devices.values():
            if slot["_on_since"] is not None:
                slot["onSeconds"] += now - slot["_on_since"]
            del slot["_on_since"]
            slot["onSeconds"] = int(slot["onSeconds"])
            out.append(slot)
        out.sort(key=lambda s: -s["turnOns"])
        top_pairs = sorted(pairs.items(), key=lambda kv: -kv[1])[:12]
        return {"days": days, "perSwitch": out,
                "coOccurrences": [{"pair": p, "count": c} for p, c in top_pairs]}
    except sqlite3.Error:
        return {"days": days, "perSwitch": [], "coOccurrences": []}


def _next_id():
    # ms-scale monotonic: a since-cursor stays valid across restarts even if
    # events.json is lost (fresh ids start at wall-clock ms ≥ any issued id).
    global _last_event_id
    _last_event_id = max(_last_event_id + 1, int(time.time() * 1000))
    return _last_event_id


def _prune_seen(now):
    # Horizon must exceed the widest re-fetch window (BACKFILL_CAP+OVERLAP),
    # or an old event re-fetched later re-ingests as a duplicate row — which
    # crashed the phone's keyed list (learned 2026-08-28).
    stale = [key for key, seen_at in _seen.items() if now - seen_at > 1800]
    for key in stale:
        del _seen[key]


def _append_unique_locked(event):
    """Ring append with absolute key uniqueness — belt to _seen's braces."""
    key = event.get("key")
    for index in range(len(_events) - 1, -1, -1):
        if _events[index].get("key") == key:
            del _events[index]
            break
    _events.append(event)
    del _events[:-EVENTS_CAP]


def load_events():
    global _events, _last_event_id
    try:
        with open(EVENTS_FILE) as handle:
            payload = json.load(handle)
        events = payload.get("events")
        if isinstance(events, list):
            # Scrub key duplicates from older rings (keep the newest per key).
            unique = {}
            for event in events:
                unique[event.get("key")] = event
            _events = sorted(unique.values(), key=lambda e: e.get("id", 0))[-EVENTS_CAP:]
            _last_event_id = max(
                int(payload.get("last_id", 0)),
                max((e.get("id", 0) for e in _events), default=0),
            )
    except (OSError, ValueError, TypeError):
        pass


def persist_events():
    """Callers hold _events_lock."""
    try:
        os.makedirs(os.path.dirname(EVENTS_FILE), exist_ok=True)
        temporary = EVENTS_FILE + ".new"
        with open(temporary, "w") as handle:
            json.dump({"last_id": _last_event_id, "events": _events}, handle)
        os.replace(temporary, EVENTS_FILE)
    except OSError:
        pass


def _append_locked(event):
    _events.append(event)
    if len(_events) > EVENTS_CAP:
        del _events[: len(_events) - EVENTS_CAP]


def poller_devices():
    """Cloud-pollable inventory: online, not IR, not the zigbee gateway."""
    if not CLOUD:
        return []
    with _snapshot_lock:
        cached = _snapshot_cache
    rows = cached[1] if cached else []
    ids = [d["id"] for d in rows if d.get("online")]
    names = {d["id"]: d.get("name") or d["id"] for d in rows}
    mod, api = tuya_api()
    if mod is None:
        return [(i, names.get(i, i)) for i in ids]
    try:
        cloud = mod._read_device_cache() or mod.list_devices(api)
    except BaseException:
        cloud = []
    keep = []
    for d in cloud:
        dev_id = d.get("id")
        cat = str(d.get("category", ""))
        if not dev_id or cat.startswith("infrared") or cat == "wg2":
            continue
        if ids and dev_id not in ids:
            continue
        keep.append((dev_id, str(d.get("name") or names.get(dev_id, dev_id))))
    return keep or [(i, names.get(i, i)) for i in ids]


def fetch_logs(api, dev_id, log_type, start_ms, end_ms):
    # get_query keeps the params inside the signature, key-sorted — hand-built
    # query strings come back "sign invalid".
    try:
        r = api.get_query(f"/v1.0/devices/{dev_id}/logs",
                          {"end_time": end_ms, "size": 100,
                           "start_time": start_ms, "type": log_type},
                          quiet=True) or {}
        rows = r.get("logs", []) if isinstance(r, dict) else []
        return [(int(x.get("event_time", 0)), x.get("code"), x.get("value"))
                for x in rows if x.get("code")]
    except BaseException:
        return []


def pending_lan_devices():
    """Devices whose LAN rows still await a physical/app verdict."""
    now = time.time()
    with _events_lock:
        pending = {
            e["deviceId"]
            for e in _events
            if e.get("source") == "lan" and e.get("physical") is None
            and now - e.get("ts", 0) / 1000 < STAMP_HORIZON
        }
    return pending


def poll_cycle(start_ms, end_ms, only=None):
    mod, api = tuya_api()
    if api is None:
        return
    devices = poller_devices()
    if only is not None:
        devices = [(dev_id, name) for dev_id, name in devices if dev_id in only]
    if not devices:
        return

    def scan(entry):
        dev_id, name = entry
        return (dev_id, name,
                fetch_logs(api, dev_id, 7, start_ms, end_ms),
                fetch_logs(api, dev_id, 5, start_ms, end_ms))

    with ThreadPoolExecutor(max_workers=6, thread_name_prefix="tuya-logs") as pool:
        results = list(pool.map(scan, devices))

    now = time.time()
    changed = False
    with _events_lock:
        _prune_seen(now)
        # Commands first: they feed the physical correlation for this batch too.
        for dev_id, name, _reports, commands in results:
            buf = _cmd_buffer.setdefault(dev_id, [])
            for ts_ms, code, value in commands:
                ts_s = ts_ms / 1000
                if not any(abs(ts_s - bts) < 0.5 and bcode == code for bts, bcode in buf):
                    buf.append((ts_s, code))
                seen_key = ("cloud", dev_id, code, ts_ms, "command")
                if seen_key in _seen:
                    continue
                _seen[seen_key] = now
                event = {
                    "id": _next_id(), "ts": ts_ms, "deviceId": dev_id, "name": name,
                    "code": code, "value": value, "kind": "command",
                    "physical": False, "source": "cloud",
                    "key": _event_key(dev_id, code, ts_ms, value, "command"),
                }
                _append_unique_locked(event)
                telemetry_record(event)
                changed = True
            _cmd_buffer[dev_id] = [(ts, c) for ts, c in buf if now - ts < CMD_BUFFER_S]

        for dev_id, name, reports, _commands in results:
            buf = _cmd_buffer.get(dev_id, [])
            for ts_ms, code, value in reports:
                seen_key = ("cloud", dev_id, code, ts_ms, "report")
                if seen_key in _seen:
                    continue
                _seen[seen_key] = now
                ts_s = ts_ms / 1000
                physical = not any(
                    abs(ts_s - cts) <= PAIR_WINDOW_S and ccode == code
                    for cts, ccode in buf
                )
                # An unstamped LAN row for the same change gets stamped
                # (same key, new id) instead of a duplicate cloud row.
                stamped = False
                for index in range(len(_events) - 1, -1, -1):
                    row = _events[index]
                    if (row.get("source") == "lan" and row.get("physical") is None
                            and row.get("deviceId") == dev_id and row.get("code") == code
                            and abs(row.get("ts", 0) / 1000 - ts_s) <= LAN_MATCH_S
                            and _valnorm(row.get("value")) == _valnorm(value)):
                        updated = dict(row, id=_next_id(), physical=physical)
                        del _events[index]
                        _append_unique_locked(updated)
                        telemetry_record(updated)
                        stamped = True
                        changed = True
                        break
                if stamped:
                    continue
                event = {
                    "id": _next_id(), "ts": ts_ms, "deviceId": dev_id, "name": name,
                    "code": code, "value": value, "kind": "report",
                    "physical": physical, "source": "cloud",
                    "key": _event_key(dev_id, code, ts_ms, value, "report"),
                }
                _append_unique_locked(event)
                telemetry_record(event)
                changed = True
        if changed:
            persist_events()


def backfill_once():
    """Seed the telemetry DB with the ~7 days the cloud still remembers.

    Runs once (marker row in the DB), off the startup path. The logs endpoint
    caps at 100 rows/type/request, so walk backwards in 6h windows — plenty
    for switch traffic. Backfilled rows go to SQLite only (not the hot ring:
    nobody wants a week-old wall of events on their phone).
    """
    try:
        db = telemetry_db()
        with _db_lock:
            done = db.execute(
                "SELECT 1 FROM events WHERE key = 'meta:backfill' LIMIT 1"
            ).fetchone()
        if done:
            return
        mod, api = tuya_api()
        if api is None:
            return
        devices = poller_devices()
        now_s = time.time()
        for dev_id, name in devices:
            for back in range(0, 28):  # 28 × 6h = 7 days
                end_ms = int((now_s - back * 21600) * 1000)
                start_ms = int((now_s - (back + 1) * 21600) * 1000)
                for log_type, kind in ((7, "report"), (5, "command")):
                    for ts_ms, code, value in fetch_logs(api, dev_id, log_type, start_ms, end_ms):
                        # NULL id → rowid autoincrement; historical ids never
                        # collide with the live ring's ms-scale counters.
                        with _db_lock:
                            db.execute(
                                "INSERT OR IGNORE INTO events(ts, device_id, name, code, value, kind, physical, source, key)"
                                " VALUES(?,?,?,?,?,?,?,?,?)",
                                (ts_ms, dev_id, name, code, json.dumps(value),
                                 kind, None, "cloud",
                                 _event_key(dev_id, code, ts_ms, value, kind)),
                            )
                with _db_lock:
                    db.commit()
        with _db_lock:
            db.execute(
                "INSERT OR IGNORE INTO events(id, ts, device_id, name, code, value, kind, physical, source, key)"
                " VALUES(?,?,?,?,?,?,?,?,?,?)",
                (0, int(now_s * 1000), "meta", "meta", "backfill", '"done"',
                 "meta", None, "cloud", "meta:backfill"),
            )
            db.commit()
    except BaseException:
        pass


def cloud_poller():
    global _last_cycle_end
    if not CLOUD:
        # Its whole job was pulling cloud logs to stamp LAN rows. Those are
        # stamped at ingest now, so this would only spend a dead quota.
        return
    last_end = 0.0
    while True:
        woken = _poll_wake.wait(timeout=POLL_INTERVAL)
        _poll_wake.clear()
        if time.time() - _last_demand > DEMAND_WINDOW:
            continue  # nobody watching → zero cloud calls
        only = pending_lan_devices() | sensor_devices()
        if not only:
            continue  # nothing to enrich → zero cloud calls
        if woken:
            time.sleep(LAN_WAKE_DELAY)  # let the log reach Tuya's store
        now = time.time()
        start = max(last_end - OVERLAP_S, now - BACKFILL_CAP)
        try:
            poll_cycle(int(start * 1000), int(now * 1000), only=only)
        except BaseException:
            pass
        last_end = now
        _last_cycle_end = now


TV_POLL_INTERVAL = 120.0


def tv_watcher():
    """The TV isn't Tuya — poll tvctl (VPS→ssh→laptop→Samsung REST) while
    someone is watching the feed, and emit power transitions as events.
    First reading primes silently; a restart never fakes a power flip."""
    last_power = None
    while True:
        time.sleep(TV_POLL_INTERVAL)
        if time.time() - _last_demand > DEMAND_WINDOW:
            continue
        try:
            proc = subprocess.run(["/usr/local/bin/tvctl", "status"],
                                  capture_output=True, text=True, timeout=45)
            data = json.loads(proc.stdout.strip() or "{}")
            if not data.get("ok"):
                continue
            power = bool(data.get("power"))
        except (subprocess.TimeoutExpired, ValueError, OSError):
            continue
        if power == last_power:
            continue
        primed = last_power is not None
        last_power = power
        if not primed:
            continue
        now_ms = int(time.time() * 1000)
        with _events_lock:
            event = {
                "id": _next_id(), "ts": now_ms, "deviceId": "tv", "name": "TV",
                "code": "power", "value": power, "kind": "report",
                "physical": None, "source": "tv",
                "key": _event_key("tv", "power", now_ms, power, "report"),
            }
            _append_unique_locked(event)
            telemetry_record(event)
            persist_events()


FEED_SOURCES = [(LAN_FEED_FILE, "lan"), ("/root/served-files/uploads/home-mqtt-events.json", "mqtt")]


def lan_ingest():
    """Tail the feed files (partsbox LAN + home-watch2 MQTT) into the ring
    (~1s latency each)."""
    last_sig = {feed_path: None for feed_path, _ in FEED_SOURCES}
    while True:
        time.sleep(LAN_SCAN_INTERVAL)
        for feed_path, default_source in FEED_SOURCES:
            ingest_feed(feed_path, default_source, last_sig)


def ingest_feed(feed_path, default_source, last_sig):
    try:
        stat = os.stat(feed_path)
        sig = (stat.st_mtime_ns, stat.st_size)
        if sig == last_sig[feed_path]:
            return
        last_sig[feed_path] = sig
        with open(feed_path) as handle:
            payload = json.load(handle)
    except (OSError, ValueError):
        return
    records = payload.get("records")
    if not isinstance(records, list):
        return
    now = time.time()
    changed = False
    with _events_lock:
        _prune_seen(now)
        for rec in records[-100:]:
            try:
                dev_id = str(rec["deviceId"])
                code = str(rec["code"])
                ts_ms = int(rec["ts"])
            except (KeyError, TypeError, ValueError):
                continue
            # Ignore stale replays (retried PUTs resend a rolling window).
            if now - ts_ms / 1000 > LAN_STALE_S:
                continue
            source = str(rec.get("source") or default_source)
            seen_key = (source, dev_id, code, ts_ms, "report")
            if seen_key in _seen:
                continue
            _seen[seen_key] = now
            event = {
                "id": _next_id(), "ts": ts_ms, "deviceId": dev_id,
                "name": str(rec.get("name") or dev_id),
                "code": code, "value": rec.get("value"), "kind": "report",
                # Judged here, not by a cloud echo: the LAN feed is the only
                # source of reports now, and a report we did not command is a
                # person at the switch.
                "physical": judge_physical(dev_id, code, ts_ms), "source": source,
                "key": _event_key(dev_id, code, ts_ms, rec.get("value"), "report"),
            }
            _append_unique_locked(event)
            telemetry_record(event)
            note_values(dev_id, {code: rec.get("value")}, ts_ms)
            changed = True
        if changed:
            persist_events()
    if changed:
        _poll_wake.set()  # schedule an enrich pass for the fresh rows


def router_blob():
    """The uploaded aggregates, with freshness — served at /router."""
    try:
        stat = os.stat(ROUTER_FEED_FILE)
        with open(ROUTER_FEED_FILE) as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {"ok": False, "error": "no router feed"}
    now = time.time()
    upload_age = max(0, now - stat.st_mtime)
    observed = data.get("observed_at")
    age = now - observed if isinstance(observed, (int, float)) else None
    # Upload time is not proof that the router collector is still alive.
    ok = age is not None and 0 <= age < 900 and upload_age < 900
    collector = data.get("collector") if isinstance(data.get("collector"), dict) else {}
    reason = None
    if not ok:
        if collector.get("supported") is False:
            reason = "router_unsupported"       # the router was replaced (2026-11-24)
        elif upload_age >= 900:
            reason = "collector_down"
        else:
            reason = "router_unreachable"
    texts = {"router_unsupported": "The home router was replaced; the collector only knows the old one.",
             "collector_down": "The router collector on partsbox stopped uploading.",
             "router_unreachable": "The collector can't reach the router."}
    return {"ok": ok, "age_s": int(age) if age is not None else None,
            "upload_age_s": int(upload_age), "router": data, "stale": not ok, "reason": reason,
            "reasonText": texts.get(reason),
            "observedAt": int(observed * 1000) if isinstance(observed, (int, float)) else None}


def router_ingest():
    """Tail the router feed; reboots/WAN flaps join the activity ring.

    source:"router" rows are display-only: pending_lan_devices() filters
    source=="lan", so the cloud enricher never chases these (quota law).
    """
    last_sig = None
    while True:
        time.sleep(LAN_SCAN_INTERVAL)
        try:
            stat = os.stat(ROUTER_FEED_FILE)
            sig = (stat.st_mtime_ns, stat.st_size)
            if sig == last_sig:
                continue
            last_sig = sig
            with open(ROUTER_FEED_FILE) as handle:
                payload = json.load(handle)
        except (OSError, ValueError):
            continue
        records = payload.get("events_7d")
        if not isinstance(records, list):
            continue
        now = time.time()
        changed = False
        with _events_lock:
            _prune_seen(now)
            for rec in records[:40]:
                try:
                    ts_ms = int(rec["ts"])
                    etype = str(rec["type"])
                except (KeyError, TypeError, ValueError):
                    continue
                if now - ts_ms / 1000 > ROUTER_EVENT_HORIZON:
                    continue
                seen_key = ("router", "router", etype, ts_ms, "report")
                if seen_key in _seen:
                    continue
                _seen[seen_key] = now
                detail = str(rec.get("detail") or etype)
                event = {
                    "id": _next_id(), "ts": ts_ms, "deviceId": "router",
                    "name": "WAN", "code": etype, "value": detail,
                    "kind": "report", "physical": None, "source": "router",
                    "key": _event_key("router", etype, ts_ms, detail, "report"),
                }
                _append_unique_locked(event)
                telemetry_record(event)
                changed = True
            if changed:
                persist_events()


def events_since(since, demand=True):
    global _last_demand
    if demand:
        _last_demand = time.time()
        _poll_wake.set()  # UI demand only; passive reads consume cached events
    with _events_lock:
        rows = [e for e in _events if e.get("id", 0) > since]
        cursor = _last_event_id
    return {
        "events": rows,
        "cursor": cursor,
        "polling": time.time() - _last_demand < DEMAND_WINDOW,
        "observed_at": _last_cycle_end,
    }


class Handler(BaseHTTPRequestHandler):
    def _json(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        path = parts.path
        if path == "/tv":
            self._json(_tv_bridge.snapshot())
            return
        if path == "/ir":
            self._json(_ir_bridge.snapshot())
            return
        if path == "/devices":
            # Was cloud-only and returned [] for weeks. Serve the same inventory
            # the snapshot does, so the endpoint means something again.
            devices, _, _ = snapshot()
            self._json({"devices": devices})
            return
        if path == "/snapshot":
            devices, observed_at, cached = snapshot()
            body = {"devices": devices, "observed_at": observed_at, "cached": cached}
            if _lan_summary is not None:
                body["lan"] = _lan_summary
            self._json(body)
            return
        if path == "/events":
            query = urllib.parse.parse_qs(parts.query)
            try:
                since = int(query.get("since", ["0"])[0])
            except ValueError:
                since = 0
            self._json(events_since(since, demand=query.get("passive", ["0"])[0] != "1"))
            return
        if path == "/scene":
            if not CLOUD:
                # Scenes lived only in the cloud, and the cloud is gone. Say so
                # rather than implying the house has no scenes.
                self._json({"scenes": [], "note": "scenes are a cloud feature; disabled"})
                return
            code, out, _ = run_tuya(["scenes"])
            self._json({"scenes": parse_scenes(out)})
            return
        if path == "/router":
            self._json(router_blob())
            return
        if path == "/history":
            query = urllib.parse.parse_qs(parts.query)
            try:
                hours = min(float(query.get("hours", ["24"])[0]), 24 * 90)
            except ValueError:
                hours = 24.0
            device_id = query.get("device", [None])[0]
            if device_id and not re.fullmatch(r"[a-z0-9]{20,25}", device_id):
                device_id = None
            self._json({"events": telemetry_history(hours, device_id)})
            return
        if path == "/stats":
            query = urllib.parse.parse_qs(parts.query)
            try:
                days = max(1, min(int(query.get("days", ["7"])[0]), 90))
            except ValueError:
                days = 7
            self._json(telemetry_stats(days))
            return
        if path == "/cast":
            state = cast_status()
            if state is None:
                self._json({"error": "Cast bridge unavailable"}, 502)
                return
            self._json(state)
            return
        if path == "/ac":
            state, error = ac_state()
            if state is None:
                self._json({"error": error}, 502)
                return
            self._json(state)
            return
        match = re.match(r"^/shadow/([a-z0-9]+)$", path)
        if match:
            self._json({"device_id": match.group(1), "status": shadow(match.group(1))})
            return
        self._json({"error": "not found"}, 404)

    def do_POST(self):
        if self.path == "/ac":
            length = int(self.headers.get("Content-Length", "0"))
            try:
                request = json.loads(self.rfile.read(length) or b"{}")
            except json.JSONDecodeError:
                self._json({"error": "invalid json"}, 400)
                return
            args = ac_args(request) if isinstance(request, dict) else None
            if args is None:
                self._json({"error": "invalid ac request"}, 400)
                return
            with _ac_lock:
                ok, out = acctl(args)
                state, _error = ac_state()
            if not ok:
                self._json({"error": out, "state": state}, 502)
                return
            self._json({"ok": True, "result": out, "state": state, "lane": "ir"})
            return
        if self.path == "/cast":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4096:
                    self._json({"error": "Invalid cast request size"}, 413)
                    return
                request = json.loads(self.rfile.read(length))
            except (ValueError, json.JSONDecodeError):
                self._json({"error": "Invalid cast request"}, 400)
                return
            args = cast_args(request) if isinstance(request, dict) else None
            if args is None:
                self._json({"error": "Invalid cast request"}, 400)
                return
            status, body = cast_run(args)
            self._json(body, status)
            return
        if self.path == "/tv":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4096:
                    self._json({"error": "Invalid TV command size"}, 413)
                    return
                self._json(_tv_bridge.send(json.loads(self.rfile.read(length))))
            except (ValueError, json.JSONDecodeError):
                self._json({"error": "Invalid TV command"}, 400)
            except TvError as error:
                self._json({"error": str(error)}, error.status)
            return
        if self.path == "/ir":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4096:
                    self._json({"error": "Invalid IR command size"}, 413)
                    return
                request = json.loads(self.rfile.read(length))
                self._json(_ir_bridge.send(request))
            except (ValueError, json.JSONDecodeError):
                self._json({"error": "Invalid IR command"}, 400)
            except IrError as error:
                self._json({"error": str(error)}, error.status)
            return
        if self.path == "/note":
            # A LAN write made by another local controller (the helm has its own
            # direct partsbox path). Without this the bridge cannot tell that
            # change apart from a hand on the wall, and calls every app toggle
            # a physical press.
            length = int(self.headers.get("Content-Length", "0"))
            try:
                request = json.loads(self.rfile.read(length) or b"{}")
            except json.JSONDecodeError:
                self._json({"error": "invalid json"}, 400)
                return
            device_id = str(request.get("device_id") or "")
            code = str(request.get("code") or "")
            if not re.fullmatch(r"[a-z0-9]{20,25}", device_id) or not re.fullmatch(r"[A-Za-z0-9_]{1,40}", code):
                self._json({"error": "invalid note"}, 400)
                return
            record_command(device_id, code)
            self._json({"noted": True})
            return
        if self.path == "/scene":
            length = int(self.headers.get("Content-Length", "0"))
            try:
                request = json.loads(self.rfile.read(length) or b"{}")
            except json.JSONDecodeError:
                self._json({"error": "invalid json"}, 400)
                return
            target = str(request.get("scene_id") or request.get("name") or "")
            if not re.fullmatch(r"[A-Za-z0-9_-]{2,64}", target):
                self._json({"error": "invalid scene"}, 400)
                return
            if not CLOUD:
                self._json({"error": "scenes are a cloud feature; disabled"}, 502)
                return
            code, out, err = run_tuya(["scene", target])
            if code != 0:
                self._json({"error": err.strip() or out.strip() or "trigger failed"}, 502)
                return
            self._json({"scene": target, "ok": True})
            return
        if self.path != "/command":
            self._json({"error": "not found"}, 404)
            return
        length = int(self.headers.get("Content-Length", "0"))
        try:
            request = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self._json({"error": "invalid json"}, 400)
            return
        device_id = str(request.get("device_id", ""))
        code = str(request.get("code", ""))
        value = request.get("value")
        if not re.fullmatch(r"[a-z0-9]{20,25}", device_id) or not re.fullmatch(r"[a-z0-9_]{1,32}", code):
            self._json({"error": "invalid device or code"}, 400)
            return
        lan = try_lan_command(device_id, code, value)
        if lan:
            with _cache_lock:
                _shadow_cache.pop(device_id, None)
            self._json({"device_id": device_id, "code": code, "value": value,
                        "ok": True, "lane": "lan"})
            return
        if not CLOUD:
            reason = getattr(_last_lan_error, "reason", None) or "no_lan_route"
            text = REASON_TEXT.get(reason) if reason != "no_lan_route" else "no LAN route for that device or code"
            self._json({"error": text, "reason": reason}, 502)
            return
        code_result, out, err = run_tuya(["set", device_id, code, json.dumps(value)])
        # Invalidate the cached shadow; the next read reflects the command.
        with _cache_lock:
            _shadow_cache.pop(device_id, None)
        if code_result != 0:
            self._json({"error": err.strip() or out.strip() or "command failed"}, 502)
            return
        self._json({"device_id": device_id, "code": code, "value": value, "ok": True, "lane": "cloud"})

    def log_message(self, *_):
        pass


def snapshot_keeper():
    """2026-10-19: keep the inventory fresh while nobody asks. Refresh-on-read
    meant the first caller after an idle stretch got a snapshot past the 600 s
    sharing limit, so shared workspaces (gf) saw "Live device status is
    unavailable" until a second try."""
    while True:
        try:
            schedule_snapshot_refresh()
        except Exception as exc:
            print(f"warning: snapshot keeper: {exc}", flush=True)
        time.sleep(SNAPSHOT_TTL)


# Casting for shared workspaces (2026-10-19). The owner's Hermes shells out to
# `cast`/`ytcast` as root; an isolated workspace has no shell, so its broker
# forwards a closed set of actions here. Arguments are validated and passed as
# argv (never a shell). The bridge lives on partsbox (2026-10-19); --no-wake just
# guarantees a dead bridge fails fast instead of waiting on a laptop wake.
CAST_BIN, YTCAST_BIN = "/usr/local/bin/cast", "/usr/local/bin/ytcast"
CAST_KINDS = ("image", "video", "audio")
CAST_QUALITIES = ("480p", "720p", "1080p")
_cast_lock = threading.Lock()
_YT_ID = re.compile(r"[A-Za-z0-9_-]{11}")
_CAST_URL = re.compile(r"https://[^\s\x00-\x1f\x7f]{1,2000}")


def _public_cast_url(url):
    """Public https only: the laptop fetches it, so no LAN/loopback targets."""
    if not isinstance(url, str) or not _CAST_URL.fullmatch(url):
        return False
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if not host or host == "localhost" or host.endswith((".local", ".lan", ".internal", ".localhost")):
        return False
    try:
        ipaddress.ip_address(host)
        return False
    except ValueError:
        return "." in host


def _cast_text(value, limit):
    if not isinstance(value, str):
        return None
    value = " ".join(value.split())
    if not value or len(value) > limit or value.startswith("-"):
        return None
    return value


def cast_args(request):
    """argv for one validated cast request, or None."""
    action = request.get("action")
    extra = set(request) - {"action", "url", "kind", "title", "quality", "query", "video", "season", "episode"}
    if extra:
        return None
    if action == "stop" and set(request) == {"action"}:
        return [CAST_BIN, "stop"]
    if action == "media":
        url, kind = request.get("url"), request.get("kind")
        if not _public_cast_url(url) or set(request) - {"action", "url", "kind"}:
            return None
        if kind is not None and kind not in CAST_KINDS:
            return None
        return [CAST_BIN, url] + ([kind] if kind else []) + ["--no-wake"]
    if action == "movie":
        title, quality = _cast_text(request.get("title"), 200), request.get("quality")
        if title is None or set(request) - {"action", "title", "quality"}:
            return None
        if quality is not None and quality not in CAST_QUALITIES:
            return None
        return [CAST_BIN, "movie", title] + (["--quality", quality] if quality else []) + ["--no-wake"]
    if action == "episode":
        title, season, episode = _cast_text(request.get("title"), 200), request.get("season"), request.get("episode")
        if (title is None or set(request) - {"action", "title", "season", "episode"}
                or type(season) is not int or type(episode) is not int
                or not 0 <= season <= 99 or not 1 <= episode <= 999):
            return None
        return [CAST_BIN, "episode", title, str(season), str(episode), "--no-wake"]
    if action == "youtube":
        query = _cast_text(request.get("query"), 200)
        if query is None or set(request) - {"action", "query"} or any(w.startswith("-") for w in query.split(" ")):
            return None
        return [YTCAST_BIN, "yt"] + query.split(" ")
    if action == "youtube_video":
        video = request.get("video")
        if not isinstance(video, str) or not _YT_ID.fullmatch(video) or set(request) - {"action", "video"}:
            return None
        return [YTCAST_BIN, "play-id", video]
    return None


def cast_status():
    try:
        proc = subprocess.run([CAST_BIN, "status", "--no-wake"], capture_output=True, text=True, timeout=20)
        body = json.loads(proc.stdout or "{}")
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return None
    if not isinstance(body, dict):
        return None
    # No laptop_awake: the bridge lives on partsbox now and that field made a
    # workspace Hermes blame a "sleeping laptop" for TV-side failures (10-19).
    return {k: body.get(k) for k in ("ok", "bridge", "current", "type", "since") if k in body}


def cast_run(args):
    if not _cast_lock.acquire(False):
        return 409, {"error": "A cast is already starting; nothing was queued"}
    try:
        # rutor-first starts a torrent (metadata, track probe, first fragments) before the TV.
        proc = subprocess.run(args, capture_output=True, text=True, timeout=620)
    except subprocess.TimeoutExpired:
        return 504, {"error": "Cast did not confirm in time; the TV state is unknown. No automatic retry."}
    except OSError:
        return 502, {"error": "Cast helper unavailable"}
    finally:
        _cast_lock.release()
    out = (proc.stdout or "").strip()[-2000:]
    if proc.returncode:
        err = ((proc.stderr or "").strip() or out)[-600:]
        return 502, {"ok": False, "error": err or "Cast failed", "code": proc.returncode}
    return 200, {"ok": True, "result": out, "status": "command-accepted", "physicalVerified": False}


def main():
    load_events()
    load_last_values()
    threading.Thread(target=snapshot_keeper, name="tuya-snapshot-keeper", daemon=True).start()
    # Backfill must not block live polling — ~670 sequential cloud calls.
    threading.Thread(target=backfill_once, name="tuya-backfill", daemon=True).start()
    threading.Thread(target=cloud_poller, name="tuya-cloud-poller", daemon=True).start()
    threading.Thread(target=lan_ingest, name="tuya-lan-ingest", daemon=True).start()
    threading.Thread(target=router_ingest, name="router-ingest", daemon=True).start()
    threading.Thread(target=tv_watcher, name="tv-watcher", daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"relay-tuya-bridge on 127.0.0.1:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
