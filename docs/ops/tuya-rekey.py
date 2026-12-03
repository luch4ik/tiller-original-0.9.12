#!/usr/bin/env python3
"""tuya-rekey — fetch fresh Tuya local keys from the owner's Smart Life account
(no IoT Core quota) and roll them out to the house helpers.

Why: re-pairing a device in Smart Life issues it a new local key. The LAN
helpers on partsbox then get "Err 914 Check device key or version", and the
house goes dark for Tiller (2026-11). The Tuya IoT Core trial quota is
exhausted, so tinytuya's cloud wizard is out. The Smart Life sharing login, the
same user-code + QR flow Home Assistant's Tuya integration uses, lists every
device WITH its local_key and costs no quota.

Runs on example-vps-secondary as root (tuya_sharing is installed there, home-watch2's token
lives there, and partsbox is reachable as `partsbox-lan`).

  tuya-rekey qr  < user-code              ask for a login QR; prints {"qr": ...} (render it as a QR code)
  tuya-rekey wait [--minutes N] [--apply]  poll until the owner scans + confirms, then save the session
                                           (and with --apply: fetch + apply)
  tuya-rekey fetch [--dry-run]             session -> device list + keys -> KEYS_FILE (0600) + summary
  tuya-rekey apply [--no-restart]          KEYS_FILE -> partsbox key file, read-only LAN check,
                                           restart home-lan-watch + home-watch2, refresh the bridge inventory
  tuya-rekey status                        session alive? partsbox key file summary? (read-only)

Owner action (once): Smart Life app -> Me -> Settings (gear) -> Account and
Security -> User Code gives the code; after `qr`, scan the QR with the Smart
Life app (Me -> scan icon, top right) and confirm the login.

Never prints a local key, token or the user code; keys appear only as
sha256 fingerprints (first 8 hex).
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time

CONF_DIR = "/root/.config/luchik"
TOKEN_FILE = os.path.join(CONF_DIR, "tuya_user_token.json")      # home-watch2's session
QR_STATE = os.path.join(CONF_DIR, "tuya-rekey-qr.json")
KEYS_FILE = os.path.join(CONF_DIR, "home-devices.json")           # VPS copy of the partsbox key file
INVENTORY_FILE = "/var/lib/relay-tuya/inventory.json"              # non-secret: what the bridge lists
HEALTH_FILE = os.path.join(CONF_DIR, "home-watch2.health.json")    # home-watch2's own health (no secrets)
PARTSBOX = os.environ.get("TUYA_REKEY_PARTSBOX", "partsbox-lan")
PARTSBOX_KEYS = "~/.config/tiller/home-devices.json"
# Home Assistant's Tuya integration constants (homeassistant/components/tuya/const.py);
# the existing session file, when present, supplies the values it was made with.
HA_CLIENT_ID = "HA_3y9q4ak7g4ephrvke"
HA_SCHEMA = "haauthorize"
QR_PREFIX = "tuyaSmart--qrLogin?token="
POLL_S = 3.0
NO_LOGIN = 10            # `wait` exit code: nobody scanned in time (anything else: login happened)
PENDING_KEEP_S = 900.0   # QR tokens "expire in minutes" (undocumented); poll every recent one
NODE_RE = re.compile(r"^[0-9a-f]{16}$")


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def fingerprint(secret):
    return hashlib.sha256(secret.encode()).hexdigest()[:8] if secret else None


def say(**fields):
    print(json.dumps(fields, sort_keys=True), flush=True)


def write_private(path, data):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    temporary = path + ".tmp"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump(data, handle, indent=1, sort_keys=True)
        handle.write("\n")
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)


def backup(path):
    if os.path.exists(path):
        target = f"{path}.bak-{time.strftime('%Y%m%d-%H%M%S')}"
        shutil.copy2(path, target)
        return target
    return None


def read_json(path):
    try:
        with open(path) as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def app_identity():
    """(client_id, schema) the previous session used, else Home Assistant's."""
    previous = read_json(TOKEN_FILE) or {}
    return previous.get("client_id") or HA_CLIENT_ID, previous.get("schema") or HA_SCHEMA


# ------------------------------------------------------------------- login

def cmd_qr(args):
    from tuya_sharing.user import LoginControl
    user_code = sys.stdin.readline().strip()
    if not re.fullmatch(r"[A-Za-z0-9]{4,32}", user_code or ""):
        say(ok=False, error="no user code on stdin (Smart Life: Me > Settings > Account and Security > User Code)")
        return 2
    client_id, schema = app_identity()
    response = LoginControl().qr_code(client_id, schema, user_code)
    if not response.get("success"):
        say(ok=False, error="QR request refused", code=response.get("code"), msg=response.get("msg"))
        return 1
    token = (response.get("result") or {}).get("qrcode")
    if not token:
        say(ok=False, error="QR response had no qrcode token")
        return 1
    # Keep the last few tokens pending: a re-issued QR must not lose a late
    # scan of the previous image the owner may still be looking at.
    previous = pending_state()
    now = time.time()
    pending = [p for p in (previous or {}).get("pending", []) if now - p["issued_at"] < PENDING_KEEP_S][-2:]
    pending.append({"token": token, "issued_at": now})
    write_private(QR_STATE, {"pending": pending, "user_code": user_code, "client_id": client_id,
                             "schema": schema})
    # The QR text is a one-time login handle for the owner's app to approve,
    # not an account credential; it is printed so another box can render it.
    say(ok=True, qr=QR_PREFIX + token, issued_at=int(time.time()), state=QR_STATE)
    return 0


def pending_state():
    """QR state, upgraded from the single-token format."""
    state = read_json(QR_STATE)
    if state and "token" in state:
        state = {**state, "pending": [{"token": state.pop("token"), "issued_at": state.pop("issued_at", time.time())}]}
    return state


def save_session(state, info):
    """Write home-watch2's token file from a login result (old file backed up)."""
    token_response = {"access_token": info["access_token"], "refresh_token": info["refresh_token"],
                      "expire_time": info["expire_time"], "uid": info["uid"], "t": info["t"],
                      "terminal_id": info.get("terminal_id"), "endpoint": info.get("endpoint"),
                      "username": info.get("username")}
    previous = read_json(TOKEN_FILE) or {}
    session = {"client_id": state["client_id"], "schema": state["schema"], "user_code": state["user_code"],
               "terminal_id": info.get("terminal_id"), "end_point": previous.get("end_point"),
               "saved_at": int(time.time()), "token_response": token_response}
    saved = backup(TOKEN_FILE)
    write_private(TOKEN_FILE, session)
    return saved


def cmd_wait(args):
    from tuya_sharing.user import LoginControl
    state = pending_state()
    if not state or not state.get("pending"):
        say(ok=False, error=f"no pending QR ({QR_STATE}); run `tuya-rekey qr` first")
        return 2
    control = LoginControl()
    deadline = time.time() + args.minutes * 60
    last = None
    while time.time() < deadline:
        state = pending_state() or state          # `qr` may add a fresh token meanwhile
        ok, info = False, {}
        for item in reversed(state.get("pending", [])):
            try:
                ok, info = control.login_result(item["token"], state["client_id"], state["user_code"])
            except Exception as exc:  # network flap: keep polling
                ok, info = False, {"code": type(exc).__name__}
            if ok:
                break
        if ok:
            stopped = systemctl("stop", "home-watch2.service")    # one session user at a time
            saved = save_session(state, info)
            os.remove(QR_STATE)
            say(ok=True, event="logged in", endpoint=info.get("endpoint"), previous_session_backup=saved,
                home_watch2_stopped=stopped)
            try:
                code = cmd_fetch(argparse.Namespace(dry_run=False))
                if code == 0 and args.apply:
                    code = cmd_apply(argparse.Namespace(no_restart=False))
            finally:
                systemctl("start", "home-watch2.service")
            return code
        marker = (info or {}).get("code"), (info or {}).get("msg")
        if marker != last:
            say(ok=False, event="waiting for the owner to scan and confirm", code=marker[0], msg=marker[1],
                pending=len(state.get("pending", [])),
                newest_age_s=int(time.time() - state["pending"][-1]["issued_at"]) if state.get("pending") else None)
            last = marker
        time.sleep(POLL_S)
    say(ok=False, error=f"no login within {args.minutes} min; run `tuya-rekey qr` for a fresh QR")
    return NO_LOGIN


def systemctl(*args):
    try:
        return subprocess.run(["systemctl", *args], capture_output=True, text=True, timeout=30).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


# ------------------------------------------------------------------- fetch

def manager():
    from tuya_sharing import Manager
    session = read_json(TOKEN_FILE)
    if not session or "token_response" not in session:
        raise SystemExit(f"no Smart Life session in {TOKEN_FILE}; run `tuya-rekey qr` + `wait`")
    tr = session["token_response"]
    return Manager(session["client_id"], session["user_code"], session.get("terminal_id") or tr.get("terminal_id"),
                   tr["endpoint"], tr), session


def persist_session(m, session):
    """Write back whatever token the Manager ends with.

    The SDK refreshes an expiring access token on its own, and refresh tokens
    rotate: an unsaved refresh leaves the file holding a dead token, which is
    precisely the "sign invalid" that killed home-watch2 in 2026-11.
    """
    info = m.customer_api.token_info
    tr = dict(session.get("token_response") or {})
    now_ms = int(time.time() * 1000)
    tr.update({"access_token": info.access_token, "refresh_token": info.refresh_token, "uid": info.uid,
               "expire_time": int(max(0, (info.expire_time - now_ms) / 1000)), "t": now_ms})
    if tr != session.get("token_response"):
        write_private(TOKEN_FILE, {**session, "token_response": tr, "saved_at": int(time.time())})


def node_of(device):
    for value in (getattr(device, "node_id", None), getattr(device, "uuid", None)):
        if isinstance(value, str) and NODE_RE.fullmatch(value):
            return value
    return None


def device_rows(devices):
    """CustomerDevice objects -> {id: row}. Rows hold the local key: KEYS_FILE only."""
    rows = {}
    for device in devices:
        strategy = getattr(device, "local_strategy", None) or {}
        dps = {str(dp): (info or {}).get("status_code") for dp, info in strategy.items()
               if (info or {}).get("status_code")}
        rows[device.id] = {
            "name": device.name, "category": device.category, "key": getattr(device, "local_key", None) or None,
            "sub": bool(getattr(device, "sub", False)), "node_id": node_of(device) if getattr(device, "sub", False) else None,
            "product_id": getattr(device, "product_id", None), "product_name": getattr(device, "product_name", None),
            "uuid": getattr(device, "uuid", None), "online": bool(getattr(device, "online", False)),
            "active_time": getattr(device, "active_time", None), "dps": dps,
        }
    return rows


def summary(rows, previous=None):
    """What changed, with no secret in it."""
    before = (previous or {}).get("devices") or {}
    out = []
    for device_id, row in sorted(rows.items(), key=lambda kv: (kv[1]["category"] != "wg2", kv[1]["name"] or "")):
        old = before.get(device_id) or {}
        out.append({"id": device_id, "name": row["name"], "category": row["category"], "sub": row["sub"],
                    "node_id": row["node_id"], "online": row["online"], "key_sha8": fingerprint(row["key"]),
                    "key_changed": None if not old else fingerprint(row["key"]) != fingerprint(old.get("key")),
                    "new_device": device_id not in before, "dps": len(row["dps"])})
    gone = [{"id": i, "name": r.get("name")} for i, r in before.items() if i not in rows]
    return out, gone


def cmd_fetch(args):
    # One session user at a time: home-watch2 refreshing concurrently would
    # invalidate whichever refresh token the other one holds.
    was_running = systemctl("is-active", "--quiet", "home-watch2.service")
    if was_running:
        systemctl("stop", "home-watch2.service")
    try:
        m, session = manager()
        try:
            m.update_device_cache()
        finally:
            persist_session(m, session)
    finally:
        if was_running:
            systemctl("start", "home-watch2.service")
    rows = device_rows(m.device_map.values())
    previous = read_json(KEYS_FILE)
    devices, gone = summary(rows, previous)
    config = {"schema": 1, "updated_at": now_iso(), "source": "smart-life-sharing (tuya-rekey)",
              "homes": [getattr(h, "name", None) for h in getattr(m, "user_homes", [])], "devices": rows}
    if not args.dry_run:
        backup(KEYS_FILE)
        write_private(KEYS_FILE, config)
        inventory = {"updated_at": config["updated_at"], "source": config["source"],
                     "devices": [{k: v for k, v in row.items() if k != "key"} | {"id": device_id}
                                 for device_id, row in rows.items()]}
        try:
            os.makedirs(os.path.dirname(INVENTORY_FILE), exist_ok=True)
            write_private(INVENTORY_FILE, inventory)
        except OSError as exc:
            say(ok=False, warning=f"bridge inventory not written: {exc}")
    say(ok=True, event="fetched", devices=devices, removed=gone, written=None if args.dry_run else KEYS_FILE)
    return 0


# ------------------------------------------------------------------- apply

def ssh(command, data=None, timeout=90):
    return subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", PARTSBOX, command],
                          input=data, capture_output=True, text=True, timeout=timeout)


def cmd_apply(args):
    config = read_json(KEYS_FILE)
    if not config or not config.get("devices"):
        say(ok=False, error=f"no fetched keys in {KEYS_FILE}; run `tuya-rekey fetch`")
        return 2
    push = ssh("umask 077; mkdir -p ~/.config/tiller; f=" + PARTSBOX_KEYS + "; "
               "[ -f \"$f\" ] && cp -p \"$f\" \"$f.bak-$(date +%Y%m%d-%H%M%S)\"; "
               "cat > \"$f.new\" && chmod 600 \"$f.new\" && mv \"$f.new\" \"$f\" && echo stored",
               data=json.dumps(config, indent=1, sort_keys=True))
    if push.returncode != 0 or "stored" not in push.stdout:
        say(ok=False, error="could not store the key file on partsbox", detail=push.stderr.strip()[-300:])
        return 1
    check = ssh("TILLER_LAN_SCAN_SECONDS=15 bin/homectl status --json", timeout=120)
    try:
        lan = json.loads(check.stdout)
    except ValueError:
        lan = {"ok": False, "reason": "no JSON from homectl", "stderr": check.stderr.strip()[-300:]}
    restarted = {}
    if not args.no_restart:
        restarted["home-lan-watch"] = ssh(
            "systemctl --user restart home-lan-watch.service 2>/dev/null && echo systemd || "
            "(pkill -f '^/home/example/.venvs/tuya/bin/python /home/example/.local/bin/home-lan-watch.py'; sleep 2; "
            "setsid nohup /home/example/.venvs/tuya/bin/python /home/example/.local/bin/home-lan-watch.py "
            ">> ~/.home-lan-watch.log 2>&1 < /dev/null & echo nohup)").stdout.strip()
        restarted["home-watch2"] = systemctl("restart", "home-watch2.service")
    say(ok=bool(lan.get("ok")), event="applied", lan_reason=lan.get("reason"),
        gateway=lan.get("gateway"), curtain2=lan.get("curtain2"),
        devices={k: v.get("state") for k, v in (lan.get("devices") or {}).items()}, restarted=restarted)
    return 0 if lan.get("ok") else 3


def cmd_status(args):
    """Read-only: no API call (a call could rotate the session under home-watch2)."""
    session = read_json(TOKEN_FILE) or {}
    tr = session.get("token_response") or {}
    watcher = subprocess.run(["systemctl", "show", "home-watch2.service", "-p", "ActiveState,SubState,NRestarts"],
                             capture_output=True, text=True).stdout.split()
    # Only what happened since this session was saved counts: the journal
    # still holds the old session's failures (that misled a first version).
    since = ["--since", f"@{int(session['saved_at'])}"] if session.get("saved_at") else ["-n", "30"]
    log = subprocess.run(["journalctl", "-u", "home-watch2.service", *since, "--no-pager", "-o", "cat"],
                         capture_output=True, text=True).stdout
    health = read_json(HEALTH_FILE) or {}
    now = time.time()
    running = "ActiveState=active" in watcher and "SubState=running" in watcher
    health_fresh = bool(health) and now - health.get("updated_at", 0) / 1000 < 60
    persisted_age = now - tr["t"] / 1000 if tr.get("t") else None
    sign_invalid = "sign invalid" in log
    if health_fresh:
        alive = running and not sign_invalid and health.get("mqtt_connected") and not health.get("rebuild_failures")
    else:   # a home-watch2 without the health file: it persists the token every 60 s while healthy
        alive = running and not sign_invalid and persisted_age is not None and persisted_age < 180
    error = "sign invalid since the session was saved (run tuya-rekey qr + wait)" if sign_invalid else (
        health.get("last_error") if health_fresh and health.get("rebuild_failures") else None)
    keys = read_json(KEYS_FILE) or {}
    remote = ssh("python3 -c \"import json,os; d=json.load(open(os.path.expanduser('" + PARTSBOX_KEYS + "'))); "
                 "print(json.dumps({'updated_at': d.get('updated_at'), 'source': d.get('source'), "
                 "'devices': len(d.get('devices', {}))}))\"", timeout=30)
    expires_in = (tr["t"] / 1000 + tr.get("expire_time", 0)) - now if tr.get("t") else None
    say(ok=bool(alive), home_watch2=watcher, session={"present": bool(tr), "alive": bool(alive), "error": error,
                                 "saved_at": session.get("saved_at"), "endpoint": tr.get("endpoint"),
                                 "persisted_age_s": int(persisted_age) if persisted_age is not None else None,
                                 "access_token_expires_in_s": int(expires_in) if expires_in is not None else None},
        health={k: health.get(k) for k in ("mqtt_connected", "last_event_at", "rebuild_failures", "last_error",
                                            "devices", "updated_at")} if health else None,
        vps_keys={"updated_at": keys.get("updated_at"), "devices": len(keys.get("devices") or {})},
        partsbox_keys=(remote.stdout.strip() or remote.stderr.strip()[-200:]))
    return 0 if alive else 1


def main(argv=None):
    parser = argparse.ArgumentParser(prog="tuya-rekey", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("qr")
    wait = sub.add_parser("wait")
    wait.add_argument("--minutes", type=float, default=10.0)
    wait.add_argument("--apply", action="store_true")
    fetch = sub.add_parser("fetch")
    fetch.add_argument("--dry-run", action="store_true")
    apply = sub.add_parser("apply")
    apply.add_argument("--no-restart", action="store_true")
    sub.add_parser("status")
    args = parser.parse_args(argv)
    return {"qr": cmd_qr, "wait": cmd_wait, "fetch": cmd_fetch, "apply": cmd_apply, "status": cmd_status}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
