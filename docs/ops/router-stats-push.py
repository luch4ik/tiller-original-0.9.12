#!/usr/bin/env python3
"""Push router telemetry aggregates to hermes for the Tiller insights feed.

One-shot (cron */5): reads router-stats.db (written by router-stats-watch.py),
computes WAN throughput/uptime/GPON aggregates + the recent event ledger, and
PUTs one JSON to hermes /up/router-stats.json (occupancy_push upload creds).
The VPS relay-tuya-bridge tails the uploaded file: events join the home
activity ring as source:"router", aggregates serve at bridge /router.
"""
import json
import os
import re
import sqlite3
import subprocess
import time
import urllib.parse

import requests

DB = os.path.expanduser("~/.local/state/router-stats.db")
ENV_FILE = os.path.expanduser("~/.config/occupancy-push.env")
# 2026-11-28: legacy.example.invalid lapsed; example.invalid carries the same /up shim.
FEED_URL = os.environ.get("TILLER_ROUTER_FEED_URL", "https://hermes.example.invalid/up/router-stats.json")


def upload_key():
    with open(ENV_FILE) as handle:
        for line in handle:
            line = line.strip()
            if line.startswith("UPLOAD_KEY="):
                return line.split("=", 1)[1].strip().strip('"')
    return None


def collector_info():
    """Is the router this collector knows still the house's gateway? (non-secret)

    The 2026-11-24 swap replaced the FAST5674 with a different router: the
    collector kept polling an address that no longer exists, and the feed went
    stale without saying why. The bridge reads `supported` to explain it.
    """
    host = None
    try:
        with open(ENV_FILE) as handle:
            for line in handle:
                if line.startswith("ROUTER_URL="):
                    host = urllib.parse.urlsplit(line.split("=", 1)[1].strip().strip('"')).hostname
    except OSError:
        pass
    gateway = None
    try:
        out = subprocess.run(["ip", "-4", "route", "show", "default"], capture_output=True,
                             text=True, timeout=5).stdout
        match = re.search(r"default via (\S+)", out)
        gateway = match.group(1) if match else None
    except (OSError, subprocess.SubprocessError):
        pass
    return {"router": host, "gateway": gateway, "supported": bool(host and gateway and host == gateway)}


def rates(rows):
    """(ts, rx_bytes, tx_bytes) rows -> per-interval Mbit/s, reset-safe."""
    out = []
    for (t0, rx0, tx0), (t1, rx1, tx1) in zip(rows, rows[1:]):
        dt = t1 - t0
        if dt <= 0 or dt > 600 or rx1 < rx0 or tx1 < tx0:
            continue  # gap or counter reset
        out.append((t1, (rx1 - rx0) * 8 / dt / 1e6, (tx1 - tx0) * 8 / dt / 1e6))
    return out


def span(samples, since):
    part = [s for s in samples if s[0] >= since]
    if not part:
        return None
    return {
        "rx_mbps_avg": round(sum(s[1] for s in part) / len(part), 3),
        "rx_mbps_peak": round(max(s[1] for s in part), 3),
        "tx_mbps_avg": round(sum(s[2] for s in part) / len(part), 3),
        "tx_mbps_peak": round(max(s[2] for s in part), 3),
    }


def main():
    now = int(time.time())
    db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)

    state = db.execute(
        "SELECT ts, wan_status, wan_lastchange, uptime, boots, cpu_temp,"
        " gpon_rx, gpon_tx, gpon_temp, gpon_voltage, gpon_bias"
        " FROM router_state ORDER BY ts DESC LIMIT 1").fetchone()
    counters = db.execute(
        "SELECT ts, rx_bytes, tx_bytes FROM wan_counters"
        " WHERE ts >= ? ORDER BY ts", (now - 25 * 3600,)).fetchall()
    events = db.execute(
        "SELECT ts, kind, detail FROM router_events"
        " WHERE ts >= ? ORDER BY ts DESC LIMIT 40", (now - 7 * 86400,)).fetchall()

    samples = rates(counters)
    hourly = {}
    for ts, rx, tx in samples:
        hourly.setdefault(ts - ts % 3600, []).append((rx, tx))

    def evtype(kind, detail):
        if kind == "reboot":
            return "reboot"
        return "wan_down" if str(detail).endswith("->Down") else "wan_up"

    payload = {
        "generated_at": now,
        "observed_at": state[0] if state else None,
        "counter_observed_at": counters[-1][0] if counters else None,
        "wan": None if not state else {
            "state": "up" if state[1] == "Up" else "down",
            "uptime_s": state[3],
            "boot_count": state[4],
            # the router reports "seconds since last change", relative
            "last_change_ts": state[0] - state[2] if state[2] else None,
        },
        "throughput": {
            "last_hour": span(samples, now - 3600),
            "last_24h": span(samples, now - 86400),
        },
        "hourly_24h": [
            {
                "hour_ts": hour,
                "rx_mbps_avg": round(sum(r for r, _ in vals) / len(vals), 3),
                "tx_mbps_avg": round(sum(t for _, t in vals) / len(vals), 3),
                "rx_mbps_peak": round(max(r for r, _ in vals), 3),
            }
            for hour, vals in sorted(hourly.items())
        ][-24:],
        # collector stores milli-units (voltage in micro)
        "gpon": None if not state else {
            "rx_dbm": round(state[6] / 1000, 2) if state[6] is not None else None,
            "tx_dbm": round(state[7] / 1000, 2) if state[7] is not None else None,
            "temp_c": round(state[8] / 1000, 1) if state[8] is not None else None,
            "voltage_v": round(state[9] / 1e6, 3) if state[9] else None,
            "bias_ma": round(state[10] / 1000, 2) if state[10] else None,
        },
        "cpu_temp_c": state[5] if state and state[5] else None,
        "events_7d": [
            {"ts": ts * 1000, "type": evtype(kind, detail), "detail": detail}
            for ts, kind, detail in events
        ],
        "collector": collector_info(),
    }

    key = upload_key()
    if not key:
        raise SystemExit("no UPLOAD_KEY")
    session = requests.Session()
    session.trust_env = False    # interactive shells on partsbox export a flaky HTTP proxy
    resp = session.put(
        FEED_URL,
        data=json.dumps(payload).encode(),
        headers={"Authorization": f"Bearer {key}",
                 "X-Overwrite": "1",
                 "Content-Type": "application/json"},
        timeout=20,
    )
    resp.raise_for_status()
    print(f"pushed {len(payload['events_7d'])} events, "
          f"{len(samples)} samples, http {resp.status_code}")


if __name__ == "__main__":
    main()
