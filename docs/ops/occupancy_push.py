#!/usr/bin/env python3
"""occupancy_push — stationary home-LAN presence probe (runs on partsbox via cron).

Every run: sweep the home /24, name clients via reverse DNS (the Technicolor
answers PTR for DHCP clients), scan BLE if an adapter exists, read the TV's
power state, and PUT one JSON to the VPS:

    https://hermes.example.invalid/up/home-lan.json   (Bearer key, X-Overwrite)

home-occupancy on the VPS prefers this file over the roaming laptop whenever
it is fresh, so the house keeps LAN/BT/TV eyes when the laptop leaves.

SAFETY GUARD: refuses to push unless the default gateway's MAC is the home
router — so the same script on a machine tethered to a phone hotspot can
never poison the feed with hotspot data.

Config /home/<user>/.config/occupancy-push.env:
    UPLOAD_KEY=...
    PUSH_URL=https://hermes.example.invalid/up/home-lan.json   (optional)
    HOME_GW_MACS=aa:bb:...,cc:dd:...   (optional; replaces the built-in router list)

Router associations come from ~/.local/state/router-associations.json, which
is maintained by the sole authenticated router-stats-watch.py process.

Usage: occupancy_push.py [--dry]   (--dry: print the JSON, do not push)
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

HOME_GW_MAC = "02:00:00:00:00:01"   # FGA232APTN at 192.0.2.2 (since 2026-11-24)
# Every router this house has used: the guard is about "is this the home LAN",
# and a router swap must not silently stop the feed again (11-24..11-28 it did).
HOME_GW_MACS = {HOME_GW_MAC, "02:00:00:00:00:03"}   # + Technicolor at 192.0.2.1
TV_IP = "192.0.2.3"   # fallback only: tv_ip() follows the TV MAC through DHCP
TV_MAC = "02:00:00:00:00:02"
ENV_FILE = os.path.expanduser("~/.config/occupancy-push.env")
DEFAULT_URL = "https://hermes.example.invalid/up/home-lan.json"
ROUTER_ASSOC_FILE = os.path.expanduser("~/.local/state/router-associations.json")
ROUTER_ASSOC_MAX_AGE_S = 10 * 60


def run(cmd, timeout=30):
    try:
        return subprocess.run(cmd, capture_output=True, text=True,
                              timeout=timeout).stdout
    except Exception:
        return ""


def load_env():
    env = {}
    try:
        for line in open(ENV_FILE):
            line = line.strip()
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    except OSError:
        pass
    return env


def gateway():
    m = re.search(r"default via (\d+\.\d+\.\d+\.\d+) dev (\S+)",
                  run(["ip", "route", "show", "default"]))
    return (m.group(1), m.group(2)) if m else (None, None)


def gw_mac(gw_ip, dev):
    for line in run(["ip", "neigh", "show", "dev", dev]).splitlines():
        if line.startswith(gw_ip + " "):
            m = re.search(r"lladdr\s+([0-9a-f:]{17})", line)
            if m:
                return m.group(1).lower()
    return None


def sweep(net, dev):
    # UDP ARP-trigger: phones ignore pings/TCP probes but cannot ignore ARP.
    # The wait must outlive the kernel's DELAY->PROBE cycle (delay_first_probe
    # is 5s by default; unicast probes are buffered by the AP for sleeping
    # stations), otherwise we sample our own scan artifacts instead of answers.
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setblocking(False)
    for i in range(1, 255):
        try:
            s.sendto(b"", (f"{net}.{i}", 9))
        except OSError:
            pass
    s.close()
    delay = 5.0
    try:
        with open(f"/proc/sys/net/ipv4/neigh/{dev}/delay_first_probe_time") as f:
            delay = float(f.read().strip())
    except (OSError, ValueError):
        pass
    time.sleep(min(delay + 5, 15))


def ptr(ip, gw_ip):
    try:
        name = socket.gethostbyaddr(ip)[0]
    except OSError:
        name = ""
    if not name and shutil.which("dig") and gw_ip:
        out = run(["dig", "+short", "+time=1", "+tries=1", "-x", ip, f"@{gw_ip}"],
                  timeout=4).strip().splitlines()
        name = out[0].rstrip(".") if out else ""
    if re.fullmatch(r"([0-9a-f]{2}:){5}[0-9a-f]{2}|wlan\d*|eth\d*", name, re.I):
        return ""
    return name.split(".home")[0] if name.endswith(".home") else name


STATE_FILE = os.path.expanduser("~/.local/state/occupancy-push-state.json")
SEEN_HORIZON_S = 6 * 3600


def lan_neighbours(dev, gw_ip):
    net = ".".join(gw_ip.split(".")[:3])
    sweep(net, dev)
    rows, fresh_macs = [], set()
    for line in run(["ip", "neigh", "show", "dev", dev]).splitlines():
        m = re.match(r"(\d+\.\d+\.\d+\.\d+)\s+lladdr\s+([0-9a-f:]{17})\s+(\S+)", line)
        if m and m.group(3) in ("REACHABLE", "STALE", "DELAY", "PROBE"):
            fresh = m.group(3) == "REACHABLE"
            if fresh:
                fresh_macs.add(m.group(2).lower())
            rows.append({"ip": m.group(1), "mac": m.group(2), "state": m.group(3),
                         "fresh": fresh, "name": ptr(m.group(1), gw_ip)})
    # IPv6 ND catches devices whose v4 stack is dozing; identity is the MAC.
    for line in run(["ip", "-6", "neigh", "show", "dev", dev]).splitlines():
        m = re.search(r"lladdr\s+([0-9a-f:]{17})\s+.*\bREACHABLE\b", line)
        if m:
            mac = m.group(1).lower()
            if mac not in fresh_macs:
                fresh_macs.add(mac)
                for r in rows:
                    if r["mac"].lower() == mac:
                        r["fresh"] = True
                        break
    return rows, fresh_macs


def update_seen(fresh_macs):
    """Own monotonic sighting ledger — never derive history from NUD labels."""
    now = int(time.time())
    try:
        with open(STATE_FILE) as f:
            seen = json.load(f)
    except (OSError, ValueError):
        seen = {}
    for mac in fresh_macs:
        seen[mac] = now
    seen = {m: ts for m, ts in seen.items() if now - ts < SEEN_HORIZON_S}
    try:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        tmp = STATE_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(seen, f)
        os.replace(tmp, STATE_FILE)
    except OSError:
        pass
    return seen


def router_associations(env):
    """Read EasyMesh stations cached by the sole authenticated collector.

    Do not log in here. The FAST5674 permits one session per user; the old cron
    implementation evicted the collector every three minutes and created a
    deterministic reboot cycle. A stale cache safely falls back to the existing
    ARP/ND and hysteresis signals.
    """
    try:
        with open(ROUTER_ASSOC_FILE) as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return [], "cache_missing"
    try:
        age = int(time.time()) - int(data.get("ts") or 0)
    except (TypeError, ValueError):
        return [], "cache_invalid"
    if age < 0 or age > ROUTER_ASSOC_MAX_AGE_S:
        return [], "cache_stale"
    stations = data.get("stations")
    if not isinstance(stations, list):
        return [], "cache_invalid"
    return stations, str(data.get("status") or "unknown")


def ble_scan(seconds=8):
    named, anon = [], 0
    if not shutil.which("bluetoothctl"):
        return named, anon
    run(["bluetoothctl", "--timeout", str(seconds), "scan", "on"], timeout=seconds + 8)
    for line in run(["bluetoothctl", "devices"], timeout=10).splitlines():
        m = re.match(r"Device\s+([0-9A-F:]{17})\s+(.*)", line)
        if not m:
            continue
        mac, name = m.group(1), m.group(2).strip()
        if not name or name.replace("-", ":").lower() == mac.lower():
            anon += 1
        else:
            named.append({"mac": mac.lower(), "name": name})
    return named, anon


def bt_connected():
    out = []
    if not shutil.which("bluetoothctl"):
        return out
    for line in run(["bluetoothctl", "devices", "Connected"], timeout=10).splitlines():
        m = re.match(r"Device\s+([0-9A-F:]{17})\s+(.*)", line)
        if m:
            out.append({"mac": m.group(1).lower(), "name": m.group(2)})
    return out


def tv_ip():
    """The TV's current IPv4 address: its MAC in the neighbour table, else TV_IP."""
    for line in run(["ip", "-4", "neigh", "show"]).splitlines():
        if TV_MAC in line.lower():
            return line.split()[0]
    return TV_IP


def tv_state():
    try:
        with urllib.request.urlopen(f"http://{tv_ip()}:8001/api/v2/", timeout=5) as r:
            d = json.load(r)
        return str(d.get("device", {}).get("PowerState", "unknown"))
    except Exception:
        return "unreachable"


def main():
    dry = "--dry" in sys.argv
    gw_ip, dev = gateway()
    if not gw_ip:
        print("no default route — not pushing", file=sys.stderr)
        return 1
    # prime neigh entry for the gateway, then verify it is the HOME router
    run(["ping", "-c", "1", "-W", "1", gw_ip])
    mac = gw_mac(gw_ip, dev)
    override = {m.strip().lower() for m in load_env().get("HOME_GW_MACS", "").split(",") if m.strip()}
    if mac not in (override or HOME_GW_MACS):
        print(f"gateway {gw_ip} mac={mac} is not the home router — not pushing",
              file=sys.stderr)
        return 1

    env = load_env()
    router_assoc, router_assoc_status = router_associations(env)
    named, anon = ble_scan()
    lan, fresh_macs = lan_neighbours(dev, gw_ip)
    payload = {
        "ts": int(time.time()),
        "host": socket.gethostname(),
        "lan": lan,
        "seen": update_seen(fresh_macs),
        "router_assoc": router_assoc,
        "router_assoc_status": router_assoc_status,
        "ble_seen": named,
        "ble_anon": anon,
        "bt_connected": bt_connected(),
        "tv": tv_state(),
    }
    body = json.dumps(payload).encode()
    if dry:
        print(body.decode())
        return 0

    key = env.get("UPLOAD_KEY", "")
    if not key:
        print(f"no UPLOAD_KEY in {ENV_FILE}", file=sys.stderr)
        return 1
    req = urllib.request.Request(env.get("PUSH_URL", DEFAULT_URL), data=body, method="PUT",
                                 headers={"Authorization": "Bearer " + key,
                                          "X-Overwrite": "1",
                                          "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        if r.status != 200:
            print(f"push failed: HTTP {r.status}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
