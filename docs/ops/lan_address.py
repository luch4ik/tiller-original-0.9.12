"""lan_address — find a Tuya device on the home LAN after DHCP or router changes.

* Discovery is passive UDP only (tinytuya scanner, poll=False, no subnet sweep),
  matched by the exact device id. It never sends a device command.
* What a scan hears persists in CACHE (non-secret: id -> ip, protocol version,
  product key, when). One scan then serves every helper — homectl, the watcher,
  irctl — until the next change, instead of each re-discovering on every call.
* The protocol version comes from the device's own broadcast, so a firmware
  update from 3.4 to 3.5 (the gateway did exactly that by 2026-11) is followed
  instead of pinned.
* A device that a scan did not hear is not rescanned for MISS_BACKOFF, so a
  powered-off device costs one scan, not one per command.

The 2026-11-24 router swap moved the house from 10.0.0.0/24 to 192.168.1.0/24;
the old resolver listened 3 s (gateways broadcast every few seconds and were
missed) and forgot what it heard at exit.
"""
import fcntl
import ipaddress
import json
import os
import socket
import time

CACHE_FILE = os.path.expanduser(os.environ.get("TILLER_LAN_CACHE", "~/.local/state/tiller/lan-addresses.json"))
SCAN_SECONDS = float(os.environ.get("TILLER_LAN_SCAN_SECONDS", "18"))  # the scanner stops early once heard
MISS_BACKOFF = 120.0     # s: a device a scan did not hear is not rescanned before this
CONFIRM_FRESH = 600.0    # s: a scan sighting this recent needs no re-confirmation
PORT = 6668


def _now():
    return time.time()


def _empty():
    return {"devices": {}, "misses": {}}


def _read():
    try:
        with open(CACHE_FILE) as handle:
            data = json.load(handle)
        if isinstance(data, dict) and isinstance(data.get("devices"), dict):
            data.setdefault("misses", {})
            return data
    except (OSError, ValueError):
        pass
    return _empty()


def _write(data):
    try:
        os.makedirs(os.path.dirname(CACHE_FILE), mode=0o700, exist_ok=True)
        temporary = f"{CACHE_FILE}.{os.getpid()}.tmp"
        with open(temporary, "w") as handle:
            json.dump(data, handle, indent=1, sort_keys=True)
        os.replace(temporary, CACHE_FILE)
    except OSError:
        pass  # a read-only disk costs a rescan next time, never a failed command


def _valid(address):
    try:
        parsed = ipaddress.ip_address(address)
    except (ValueError, TypeError):
        return False
    return (parsed.version == 4 and parsed.is_private
            and not parsed.is_loopback and not parsed.is_link_local)


def _reachable(address, timeout=0.4):
    try:
        with socket.create_connection((address, PORT), timeout=timeout):
            return True
    except OSError:
        return False


def _version(value, default):
    try:
        version = float(value)
    except (TypeError, ValueError):
        return default
    return version if 3.1 <= version <= 3.9 else default


def entry(device_id):
    """The cached sighting of a device ({ip, version, product_key, seen_at, source}) or None."""
    return _read()["devices"].get(device_id)


def discover(ids=None, seconds=SCAN_SECONDS):
    """Listen for broadcasts; cache every device heard. {id: sighting}.

    One scan at a time box-wide (flock): the scanner binds the Tuya UDP ports,
    and two overlapping scans would each hear half of the house.
    """
    from tinytuya import scanner
    os.makedirs(os.path.dirname(CACHE_FILE), mode=0o700, exist_ok=True)
    with open(CACHE_FILE + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        found = scanner.devices(verbose=False, scantime=seconds, poll=False, forcescan=False,
                                byID=True, show_timer=False,
                                wantids=list(ids) if ids else None) or {}
        data = _read()
        now = _now()
        heard = {}
        for device_id, row in found.items():
            address = (row or {}).get("ip")
            if not _valid(address):
                continue
            heard[device_id] = {"ip": address, "version": _version(row.get("version"), None),
                                "product_key": row.get("productKey"), "seen_at": now, "source": "scan"}
            data["devices"][device_id] = heard[device_id]
            data["misses"].pop(device_id, None)
        for device_id in ids or ():
            if device_id not in heard:
                data["misses"][device_id] = now
        _write(data)
    return heard


def resolve(device, scan=True, seconds=SCAN_SECONDS, force=False):
    """Where to reach `device` ({"id", "ip"?, "version"?}) now. Never raises.

    Returns {"ip", "version", "source": "cache"|"config"|"scan"|"none", "found"}.
    A reachable TCP port is a cheap sign, not proof of identity: after a key
    failure at that address, call confirm().
    """
    device_id = device["id"]
    hint_ip = device.get("ip")
    hint_version = _version(device.get("version"), 3.4)
    data = _read()
    cached = data["devices"].get(device_id) or {}
    version = _version(cached.get("version"), hint_version)
    if not force:
        for address, source in ((cached.get("ip"), "cache"), (hint_ip, "config")):
            if address and _valid(address) and _reachable(address):
                return {"ip": address, "version": version, "source": source, "found": True}
    missed = data["misses"].get(device_id, 0)
    if scan and (force or _now() - missed > MISS_BACKOFF):
        try:
            heard = discover([device_id], seconds)
        except Exception:  # scanner trouble must never break a command path
            heard = {}
        row = heard.get(device_id)
        if row and _reachable(row["ip"]):
            return {"ip": row["ip"], "version": row.get("version") or version,
                    "source": "scan", "found": True}
    return {"ip": cached.get("ip") or hint_ip, "version": version, "source": "none", "found": False}


def confirm(device, seconds=SCAN_SECONDS):
    """After a key/identity failure: is the device really where we talked to it?

    A recent scan sighting counts as proof; otherwise listen again. The caller
    compares the answer with the address/version it used: same → the key really
    is rejected; different → retry there.
    """
    cached = entry(device["id"]) or {}
    if cached.get("source") == "scan" and _now() - float(cached.get("seen_at", 0)) < CONFIRM_FRESH:
        return {"ip": cached["ip"], "version": _version(cached.get("version"), None),
                "source": "cache", "found": True}
    return resolve(device, force=True, seconds=seconds)


def resolve_address(device):
    """Compatibility for old callers ({"id", "ip"} -> address)."""
    return resolve(device)["ip"] or device.get("ip")
