"""home_devices — what the partsbox LAN helpers know about the house.

Two kinds of facts, kept apart on purpose:

* The house LAYOUT — which zigbee node and datapoint is the kitchen light — is
  wiring, it never changes, and it lives here in code.
* What a re-pair in Smart Life changes — the local keys, and possibly device ids
  — lives in CONFIG (0600), written by `tuya-rekey` from the owner's Smart Life
  account. No key is ever written in this file or printed by these helpers.

Zigbee sub-devices are addressed by node id (their radio MAC), which survives a
re-pair. Their cloud device id is looked up by node id in CONFIG, falling back
to the ids known when this was written. Sub-devices talk through the gateway
session, so the gateway's key is the only key they need.

Used by homectl, curtain-status.py, home-lan-watch.py and irctl.
"""
import hashlib
import json
import os
import time

CONFIG = os.path.expanduser(os.environ.get("TILLER_HOME_DEVICES", "~/.config/tiller/home-devices.json"))
SCHEMA = 1
# A key a device rejected (Err 914) is not tried again until a backoff passes,
# unless the key itself changes: repeated failed negotiations can lock a Tuya
# device until it is power-cycled (tinytuya #581). 914 also means "handshake
# failed" (a busy device), so the backoff starts at 10 min and escalates x3 per
# repeat, capped at KEY_BACKOFF_S. Non-secret: fingerprints only.
REJECTIONS = os.path.expanduser(os.environ.get("TILLER_KEY_REJECTIONS", "~/.local/state/tiller/key-rejections.json"))
KEY_BACKOFF_S = float(os.environ.get("TILLER_KEY_BACKOFF_S", str(6 * 3600)))
KEY_BACKOFF_FIRST_S = 600.0
# The watcher's status file: a session it holds with the current key PROVES the
# key, whatever a second connection's handshake said.
WATCH_STATUS = os.path.expanduser(os.environ.get("TILLER_HOME_WATCH_STATUS",
                                                 "~/.local/state/tiller/home-lan-watch.status.json"))
WATCH_FRESH_S = 60.0

GATEWAY_ID = "000000000000000000000e"          # "Home", zigbee gateway (wg2)
CURTAIN2_ID = "0000000000000000000010"         # "1 Curtain switch 2.4G", Wi-Fi (clkg)
KITCHEN_CURTAIN_NODE = "0000000000000006"      # 2-relay module wired to a motor
IR_BLASTER_NODE = "000000000000001b"           # "zigbee IR 2", driven by irctl

# Where each device was last seen; lan_address.py keeps the live answer in its cache.
LAN_HINTS = {
    GATEWAY_ID: {"ip": "192.0.2.4", "version": 3.5},
    CURTAIN2_ID: {"ip": "192.0.2.5", "version": 3.4},
}

# homectl target -> (zigbee node id, datapoint, cloud code, owner's room name).
# 2026-11-28 re-pair: the parking module is now "Garden" (same node), and
# "Outside" is a different, single-gang module (new node; outside2 is gone).
SWITCHES = {
    "kitchen":    ("0000000000000009", 1, "switch_1", "Kitchen"),
    "livingroom": ("0000000000000009", 2, "switch_2", "Living room"),
    "bedroom":    ("0000000000000004", 1, "switch_1", "Bedroom"),
    "abovebed":   ("0000000000000003", 1, "switch_1", "Above bed"),
    "laundry":    ("0000000000000008", 1, "switch_1", "Laundry"),
    "bathroom":   ("0000000000000008", 2, "switch_2", "Bathroom"),
    "garden":     ("0000000000000007", 1, "switch_1", "Garden"),
    "outside":    ("0000000000000005", 1, "switch_1", "Outside"),
}
# Old names keep working (the helm and the bridge used them until 11-28).
ALIASES = {"living": "livingroom", "bath": "bathroom", "above-bed": "abovebed",
           "above_bed": "abovebed", "parking": "garden", "outside1": "outside", "outside2": "outside"}
SWITCH_CATEGORIES = ("kg", "tdq", "dlq", "cz", "pc")

# node id -> the cloud device id known on 2026-10-06 (Smart Life inventory).
KNOWN_NODES = {
    "0000000000000009": "000000000000000000000f",   # Main light (kitchen + living room)
    "0000000000000004": "0000000000000000000019",   # bedroom light
    "0000000000000003": "0000000000000000000011",   # above bed
    "0000000000000008": "000000000000000000000c",   # bathroom & laundry
    "0000000000000007": "0000000000000000000017",   # Garden (was "1CH Zigbee Switch Module", parking)
    "0000000000000005": "0000000000000000000013",   # Outside (single gang, paired 2026-11)
    KITCHEN_CURTAIN_NODE: "0000000000000000000015", # Kitchen curtain
    "0000000000000001": "000000000000000000000d",   # Door Sensor (mcs)
    "0000000000000002": "0000000000000000000014",   # Motion Sensor (pir)
    "000000000000000a": "0000000000000000000018",   # Switch of scene (wxkg)
    IR_BLASTER_NODE: "0000000000000000000012",      # zigbee IR 2
}

# Battery sensors: they sleep, so a missing reply is not "offline".
SENSOR_NODES = ("0000000000000001", "0000000000000002", "000000000000000a")

# Datapoint -> cloud code. CONFIG's per-device "dps" (from the Smart Life
# local strategy) wins; these defaults cover the switch modules and curtains,
# whose datapoints were verified on the LAN in 2026-08/09.
DEFAULT_DPS = {
    "switch2": {"1": "switch_1", "2": "switch_2", "14": "relay_status", "16": "switch_backlight"},
    "curtain2": {"1": "control", "2": "percent_control", "3": "cur_calibration",
                 "7": "switch_backlight", "10": "tr_timecon", "14": "light_mode"},
}
# Sensors are mapped from CONFIG when tuya-rekey has run. Until then their
# datapoints keep a neutral "dp_N" name rather than a guessed meaning.


class Registry:
    def __init__(self, data=None, state="missing", error=None):
        self.data = data or {}
        self.state = state          # "ok" | "missing" | "invalid"
        self.error = error
        self.devices = self.data.get("devices") or {}
        self._by_node = {}
        for device_id, row in self.devices.items():
            node = (row or {}).get("node_id")
            if node:
                self._by_node[str(node)] = device_id

    # -- identity -------------------------------------------------------
    def device_id_for_node(self, node_id):
        return self._by_node.get(node_id) or KNOWN_NODES.get(node_id)

    def gateway_id(self):
        for device_id, row in self.devices.items():
            if (row or {}).get("category") == "wg2":
                return device_id
        return GATEWAY_ID

    # -- secrets --------------------------------------------------------
    def key(self, device_id):
        """The local key for a device; zigbee sub-devices use the gateway's.

        The Smart Life listing can leave the gateway's own row without a key
        and put it on each sub-device instead: a sub-device's key IS the
        gateway's, so either direction works.
        """
        row = self.devices.get(device_id) or {}
        if row.get("key"):
            return row["key"]
        gateway = self.gateway_id()
        if device_id == gateway:
            for other in self.devices.values():
                if (other or {}).get("sub") and other.get("key"):
                    return other["key"]
            return None
        if row.get("sub") or device_id in KNOWN_NODES.values():
            return self.key(gateway)
        return None

    # -- endpoints (no ip here: lan_address.resolve owns the live address) --
    def endpoint(self, device_id):
        hint = LAN_HINTS.get(device_id, {})
        row = self.devices.get(device_id) or {}
        return {"id": device_id, "ip": row.get("ip_hint") or hint.get("ip"),
                "version": float(row.get("version_hint") or hint.get("version") or 3.4),
                "key": self.key(device_id)}

    def gateway(self):
        return self.endpoint(self.gateway_id())

    def curtain2(self):
        return self.endpoint(CURTAIN2_ID)

    # -- datapoints -----------------------------------------------------
    def dps(self, device_id, default=None):
        row = self.devices.get(device_id) or {}
        mapped = row.get("dps")
        if isinstance(mapped, dict) and mapped:
            return {str(k): str(v) for k, v in mapped.items()}
        return dict(DEFAULT_DPS.get(default, {})) if default else {}

    def name(self, device_id, default=None):
        return (self.devices.get(device_id) or {}).get("name") or default or device_id

    def authoritative(self):
        """True when the key file is a full Smart Life listing (tuya-rekey), so a
        device missing from it has left the account."""
        return self.state == "ok" and str(self.data.get("source", "")).startswith("smart-life-sharing")

    def has_node(self, node_id):
        return node_id in self._by_node

    def targets(self):
        """homectl target -> (node, dp, code, label, device_id).

        The layout above names the owner's rooms; a full listing decides which
        of them still exist and adds any other switch module under its own
        Smart Life name, so a newly paired module is drivable at once.
        """
        out = {}
        for target, (node, dp, code, label) in SWITCHES.items():
            device_id = self.device_id_for_node(node)
            if self.authoritative():
                row = self.devices.get(device_id) or {}
                dps = row.get("dps") or {}
                if not self.has_node(node) or (dps and dps.get(str(dp)) != code):
                    continue
            out[target] = (node, dp, code, label, device_id)
        if self.authoritative():
            covered = {node for node, *_ in out.values()} | {KITCHEN_CURTAIN_NODE}
            for device_id, row in sorted(self.devices.items()):
                node = (row or {}).get("node_id")
                if not node or node in covered or row.get("category") not in SWITCH_CATEGORIES:
                    continue
                gangs = sorted((int(dp), code) for dp, code in (row.get("dps") or {}).items()
                               if str(code).startswith("switch_") and str(code)[7:].isdigit())
                base = "".join(ch for ch in str(row.get("name") or device_id).casefold() if ch.isalnum()) or device_id
                for dp, code in gangs:
                    name = base if len(gangs) == 1 else f"{base}{code[7:]}"
                    label = row.get("name") if len(gangs) == 1 else f"{row.get('name')} {code[7:]}"
                    out.setdefault(name, (node, dp, code, label, device_id))
        return out

    def sensors(self):
        """Battery sensor nodes worth asking: on a full listing, only those still in it."""
        return [node for node in SENSOR_NODES if not self.authoritative() or self.has_node(node)]

    def summary(self):
        """Non-secret description of the config, for status output."""
        return {"state": self.state, "updated_at": self.data.get("updated_at"),
                "source": self.data.get("source"), "devices": len(self.devices),
                "error": self.error}


def fingerprint(key):
    return hashlib.sha256(key.encode()).hexdigest()[:12] if key else None


def _rejections():
    try:
        with open(REJECTIONS) as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_rejections(data):
    try:
        os.makedirs(os.path.dirname(REJECTIONS), mode=0o700, exist_ok=True)
        temporary = f"{REJECTIONS}.{os.getpid()}.tmp"
        with open(temporary, "w") as handle:
            json.dump(data, handle, indent=1, sort_keys=True)
        os.replace(temporary, REJECTIONS)
    except OSError:
        pass


def rejected(device_id, key, now=None):
    """The recorded rejection of this exact key, if still inside its backoff."""
    entry = _rejections().get(device_id)
    now = time.time() if now is None else now
    # One failed invocation (already retried inside) is only a suspicion: a
    # second client (the Smart Life app on the LAN, a concurrent homectl) makes
    # handshakes fail too. The backoff holds from the second one in a row.
    if entry and entry.get("key") == fingerprint(key) and int(entry.get("count", 2)) >= 2:
        until = float(entry.get("until") or (float(entry.get("at", 0)) + KEY_BACKOFF_S))
        if now < until:
            return entry
    return None


def mark_rejected(device_id, key, where=None):
    data = _rejections()
    previous = data.get(device_id) or {}
    same = previous.get("key") == fingerprint(key)
    count = int(previous.get("count", 1)) + 1 if same else 1
    now = time.time()
    data[device_id] = {"key": fingerprint(key), "at": now, "count": count,
                       "until": now + min(KEY_BACKOFF_S, KEY_BACKOFF_FIRST_S * 3 ** max(0, count - 2)),
                       "ip": (where or {}).get("ip"), "version": (where or {}).get("version"),
                       "first_at": previous.get("first_at") if same else now}
    _save_rejections(data)


def watcher_session(label, now=None):
    """The watcher's live session for "gateway"/"curtain2", if its status is fresh."""
    try:
        with open(WATCH_STATUS) as handle:
            status = json.load(handle)
    except (OSError, ValueError):
        return None
    now = time.time() if now is None else now
    if now - float(status.get("updated_at", 0)) / 1000.0 > WATCH_FRESH_S:
        return None
    session = (status.get("sessions") or {}).get(label)
    return session if isinstance(session, dict) else None


def key_proven(label, now=None):
    """True when the watcher holds a session opened with the current key file."""
    session = watcher_session(label, now)
    if not session or session.get("state") != "listening":
        return False
    try:
        key_file = os.stat(CONFIG).st_mtime
    except OSError:
        return False
    return float(session.get("since", 0)) / 1000.0 >= key_file


def clear_rejected(device_id):
    data = _rejections()
    if data.pop(device_id, None) is not None:
        _save_rejections(data)


def load(path=None):
    path = path or CONFIG
    try:
        with open(path) as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return Registry(state="missing", error=f"{path} not found")
    except (OSError, ValueError) as exc:
        return Registry(state="invalid", error=f"{path}: {type(exc).__name__}")
    if not isinstance(data, dict) or not isinstance(data.get("devices"), dict):
        return Registry(state="invalid", error=f"{path}: no devices map")
    return Registry(data, state="ok")


def write(data, path=None):
    """Atomically replace CONFIG (0600). Callers own the backup."""
    path = path or CONFIG
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    temporary = path + ".tmp"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump(data, handle, indent=1, sort_keys=True)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)
