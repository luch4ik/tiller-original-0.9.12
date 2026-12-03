#!/usr/bin/env python3
"""home-watch2 — Tuya MQTT realtime watcher (revived 2026-09-02 via fresh QR link).

Successor to home-watch: subscribes every device's /sta topic through the
tuya_sharing SDK and, on each state transition:
  1. logs it to the home-stats SQLite (history continuity), and
  2. appends it to /root/served-files/uploads/home-mqtt-events.json — the
     relay-tuya-bridge ingests that feed into the event ring (~1s), so MQTT
     pushes reach Tiller/Hermes instantly with zero cloud-log polling.

Deliberately OUT of scope here (owned elsewhere now): autooff countdowns
(home-autooff.service) and TV power (bridge tv_watcher).

Token file: /root/.config/luchik/tuya_user_token.json — we now own it; the
in-memory session is persisted back every 60s so restarts survive.
"""
import json
import os
import signal
import sqlite3
import threading
import time

from tuya_sharing import Manager

TOKEN_FILE = "/root/.config/luchik/tuya_user_token.json"
# 2026-11-28: health for `tuya-rekey status` (no secrets). Until then a dead
# session looked exactly like a quiet house: from 11-16 to 11-28 this process
# stayed "running" while every rebuild failed with "sign invalid".
HEALTH_FILE = "/root/.config/luchik/home-watch2.health.json"
MAX_REBUILD_FAILURES = 5     # then exit non-zero: systemd shows (and retries) a dead session
DB = "/root/.config/luchik/home-stats.db"
FEED_FILE = "/root/served-files/uploads/home-mqtt-events.json"
FEED_CAP = 200
PERSIST_EVERY = 60

_stop = threading.Event()
_lock = threading.Lock()
_last = {}          # (deviceId, code) -> last value
_records = []
_dirty = threading.Event()
_health = {"started_at": int(time.time() * 1000), "last_event_at": None, "last_error": None}


def log(msg):
    print(f"[{time.strftime('%F %T')}] {msg}", flush=True)


def build_manager():
    tr = json.load(open(TOKEN_FILE))
    m = Manager(tr["client_id"], tr["user_code"], tr["terminal_id"],
                tr["token_response"]["endpoint"], tr["token_response"])
    m.update_device_cache()
    for d in m.device_map.values():
        d.support_local = False   # cloud (code/value) report branch
    return m, tr


def persist_token(m, tr):
    try:
        ti = m.customer_api.token_info
        resp = {"access_token": ti.access_token, "refresh_token": ti.refresh_token,
                "expire_time": int(max(0, (ti.expire_time - time.time() * 1000) / 1000)),
                "uid": ti.uid, "terminal_id": tr.get("terminal_id"),
                "endpoint": tr["token_response"].get("endpoint"),
                "username": tr["token_response"].get("username"), "t": int(time.time() * 1000)}
        tr["token_response"] = resp
        tmp = TOKEN_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(tr, f, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, TOKEN_FILE)
    except Exception as e:
        log(f"token persist failed: {type(e).__name__}: {e}")


class Logger:
    def __init__(self, conn):
        self.conn = conn

    def update_device(self, device, props=None, ts_map=None):
        status = getattr(device, "status", None) or {}
        if isinstance(status, list):
            status = {s.get("code"): s.get("value") for s in status if isinstance(s, dict)}
        changed = props if props else list(status.keys())
        for code in changed:
            if code not in status:
                continue
            value = status[code]
            key = (device.id, code)
            with _lock:
                if _last.get(key) == value:
                    continue
                _last[key] = value
                ts = None
                if isinstance(ts_map, dict) and code in ts_map:
                    try:
                        ts = int(float(ts_map[code]))
                    except (TypeError, ValueError):
                        ts = None
                _records.append({"ts": ts or int(time.time() * 1000),
                                 "deviceId": device.id, "name": device.name,
                                 "code": code, "value": value,
                                 "kind": "report", "source": "mqtt"})
                del _records[:-FEED_CAP]
                try:
                    self.conn.execute("INSERT INTO device_events VALUES (?,?,?,?)",
                                      (ts / 1000.0 if ts else time.time(),
                                       device.id, code, json.dumps(value)))
                    self.conn.commit()
                except sqlite3.Error:
                    pass
            log(f"event {device.name} {code} -> {json.dumps(value)}")
            _health["last_event_at"] = int(time.time() * 1000)
        _dirty.set()


def write_health(m, connected, failures):
    try:
        data = {"pid": os.getpid(), "updated_at": int(time.time() * 1000), "started_at": _health["started_at"],
                "mqtt_connected": bool(connected), "last_event_at": _health["last_event_at"],
                "token_expires_at": int(m.customer_api.token_info.expire_time),
                "rebuild_failures": failures, "last_error": _health["last_error"],
                "devices": len(m.device_map)}
        tmp = HEALTH_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(data, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, HEALTH_FILE)
    except Exception:
        pass


def write_feed():
    with _lock:
        if not _records:
            return
        payload = json.dumps({"seq": int(time.time()), "host": "mqtt",
                              "records": list(_records)})
    tmp = FEED_FILE + ".tmp"
    with open(tmp, "w") as f:
        f.write(payload)
    os.chmod(tmp, 0o644)
    os.replace(tmp, FEED_FILE)


def feed_loop():
    while not _stop.is_set():
        _dirty.wait()
        _dirty.clear()
        try:
            write_feed()
        except OSError as e:
            log(f"feed write failed: {e}")
        _stop.wait(0.5)


def main():
    conn = sqlite3.connect(DB, check_same_thread=False)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("CREATE TABLE IF NOT EXISTS device_events"
                 "(ts REAL, device_id TEXT, code TEXT, value TEXT)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_dev ON device_events(device_id, code, ts)")
    conn.commit()

    m, tr = build_manager()
    log(f"manager up: {len(m.device_map)} devices")

    logger = Logger(conn)
    m.add_device_listener(logger)
    m.refresh_mq()
    time.sleep(3)

    def handle_sig(*_):
        log("stopping")
        _stop.set()
    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)

    def resubscribe(mgr):
        n = 0
        for dev_id in mgr.device_map:
            try:
                topic = mgr.mq.subscribe_topic(dev_id, False)
                mgr.mq.client.subscribe(topic)
                n += 1
            except Exception as e:
                log(f"subscribe {dev_id} failed: {type(e).__name__}: {e}")
        return n

    log(f"subscribed {resubscribe(m)} device topics")

    threading.Thread(target=feed_loop, daemon=True).start()

    last_persist = 0.0
    rebuild_cooldown = 60.0
    last_rebuild = 0.0
    failures = 0
    while not _stop.is_set():
        _stop.wait(5)
        now = time.time()
        # Refresh near expiry HERE, in the main thread, and persist at once: a
        # refresh inside an MQTT reconnect, concurrent with another request, is
        # the SDK's known "sign invalid" race, and an unsaved rotation leaves the
        # token file dead for the next start.
        before = m.customer_api.token_info.access_token
        try:
            m.customer_api.refresh_access_token_if_need()
        except Exception as e:
            log(f"token refresh failed: {type(e).__name__}: {e}")
        refreshed = m.customer_api.token_info.access_token != before
        if refreshed:
            log("access token refreshed")
        if refreshed or now - last_persist >= PERSIST_EVERY:
            last_persist = now
            persist_token(m, tr)
        connected = False
        try:
            connected = bool(m.mq and m.mq.client and m.mq.client.is_connected())
        except Exception:
            pass
        if not connected and now - last_rebuild >= rebuild_cooldown:
            last_rebuild = now
            log("mqtt link down — rebuilding manager")
            try:
                try:
                    m.mq.stop()
                except Exception:
                    pass
                m, tr = build_manager()
                m.add_device_listener(logger)
                m.refresh_mq()
                time.sleep(3)
                log(f"rebuilt: {len(m.device_map)} devices, subscribed {resubscribe(m)}")
                failures = 0
            except Exception as e:
                failures += 1
                _health["last_error"] = f"{type(e).__name__}: {str(e)[:160]}"
                log(f"rebuild failed ({failures}/{MAX_REBUILD_FAILURES}): {type(e).__name__}: {e}")
                if failures >= MAX_REBUILD_FAILURES:
                    write_health(m, False, failures)
                    log("giving up: the Smart Life session looks dead (sign invalid = run tuya-rekey qr + wait)")
                    raise SystemExit(1)
        write_health(m, connected, failures)
    try:
        m.mq.stop()
    except Exception:
        pass
    persist_token(m, tr)
    conn.close()
    log("stopped")


if __name__ == "__main__":
    main()
