import importlib
import importlib.machinery
import importlib.util
import json
import os
import re
import subprocess
import sys
import threading
import time
from collections import OrderedDict


REMOTES = (
    ("000000000000000000000b", "audio", "Audio", "audio"),
    ("000000000000000000001a", "tv", "TV Samsung", "tv"),
    ("0000000000000000000016", "ac", "Air living room", "ac"),
)
KEY_PATTERN = re.compile(r"[A-Za-z0-9_+\-]{1,40}")
REQUEST_PATTERN = re.compile(r"[A-Za-z0-9\-]{16,80}")


class IrError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def valid_record(record):
    if not isinstance(record, dict):
        return False
    timings = record.get("timings")
    frequency = record.get("freq", 38000)
    return (
        isinstance(timings, list) and 2 <= len(timings) <= 25000
        and all(type(duration) is int and 0 < duration <= 1000000 for duration in timings)
        and sum(timings) <= 5000000
        and type(frequency) is int and 20000 <= frequency <= 60000
    )


def local_records(blaster, zigbee=None):
    """Read stored capabilities only: no discovery, learning, or device traffic.

    The optional ESP32/Broadlink config selects that backend. Without it the
    installed irctl uses the house's Zigbee blaster over the local gateway.
    Decode its stored codes and captured references, never its old AC CLI
    pseudo-key (`<state>`) or cloud remote catalogue.
    """
    if blaster is not None and blaster.configured():
        store, backend = blaster.load_store(), "local"
    elif zigbee is not None:
        store, backend = {}, "zigbee"
        saved = zigbee.load()
        for _, remote, _, _ in REMOTES:
            records = saved.get(remote, {}) if isinstance(saved, dict) else {}
            if not isinstance(records, dict):
                continue
            for key, code in records.items():
                if not isinstance(key, str) or not KEY_PATTERN.fullmatch(key):
                    continue
                try:
                    timings = zigbee.tuyair.decode(zigbee.stream_of(code))
                    store.setdefault(remote, {})[key] = {"timings": timings}
                except (ValueError, TypeError, KeyError, IndexError):
                    continue
        refs = zigbee.load_refs()
        for key, ref in (refs.items() if isinstance(refs, dict) else []):
            if not isinstance(key, str) or not KEY_PATTERN.fullmatch(key) or key in store.get("audio", {}):
                continue
            try:
                timings = zigbee.tuyair.decode(zigbee.ref_stream(ref))
                store.setdefault("audio", {})[key] = {"timings": timings}
            except (ValueError, TypeError, KeyError, IndexError):
                continue
    else:
        return None, {}
    if not isinstance(store, dict):
        return backend, {}
    records = {}
    for _, remote, _, _ in REMOTES:
        candidates = store.get(remote, {})
        records[remote] = {
            key: record for key, record in (candidates.items() if isinstance(candidates, dict) else [])
            if isinstance(key, str) and KEY_PATTERN.fullmatch(key) and valid_record(record)
        }
    return backend, records


def local_status(blaster, zigbee=None):
    backend, records = local_records(blaster, zigbee)
    return {"configured": backend is not None, "backend": backend,
            "keys": {remote: sorted(keys) for remote, keys in records.items()},
            "readback": False}


def local_send(blaster, remote, key, zigbee=None):
    if remote not in {item[1] for item in REMOTES} or not isinstance(key, str) or not KEY_PATTERN.fullmatch(key):
        raise IrError(400, "Invalid IR control")
    backend, records = local_records(blaster, zigbee)
    if backend is None:
        raise IrError(503, "Local IR blaster is not configured")
    record = records.get(remote, {}).get(key)
    if record is None:
        raise IrError(400, "This remote has no stored code for that IR key")
    if backend == "zigbee":
        # Call the local sender directly, with one decoded stored code. Never
        # invoke irctl's free-form CLI, learning mode, or legacy AC presets.
        if zigbee.send_pulses(record["timings"], repeats=1) != 0:
            raise IrError(502, "IR gateway did not confirm the command; physical state is unknown")
    else:
        blaster.backend().send(record["timings"], record.get("freq", 38000))
    return {"ok": True, "remote": remote, "key": key}


class IrBridge:
    def __init__(self, runner=subprocess.run, clock=time.time):
        self.runner = runner
        self.clock = clock
        self.cache = None
        self.results = OrderedDict()
        self.lock = threading.Lock()

    def run(self, *args):
        command = [
            "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
            "-o", "StrictHostKeyChecking=yes", os.environ.get("TILLER_IR_HOST", "partsbox-lan"),
            "/home/example/.venvs/tuya/bin/python", "/home/example/bin/tiller-ir.py", *args,
        ]
        try:
            result = self.runner(command, capture_output=True, text=True, timeout=15)
            if result.returncode != 0:
                raise IrError(502, "Local IR helper is unavailable or the command was not confirmed")
            body = json.loads(result.stdout)
            if not isinstance(body, dict):
                raise ValueError("Invalid IR response")
            return body
        except (subprocess.TimeoutExpired, OSError, ValueError) as error:
            raise IrError(502, "IR response unavailable; physical state is unknown. No automatic retry.") from error

    def snapshot(self):
        now = self.clock()
        if self.cache and now - self.cache[0] < 30:
            return self.cache[1]
        try:
            body = self.run("status")
            configured = body.get("configured") is True
            keys = body.get("keys", {})
            if not isinstance(keys, dict):
                raise IrError(502, "Invalid IR key inventory")
            reason = None if configured else "Configure the local IR blaster before sending commands"
            backend = body.get("backend") if body.get("backend") in ("local", "zigbee") else None
        except IrError:
            configured, keys = False, {}
            backend = None
            reason = "Local IR helper is unavailable; install it and configure the blaster"
        remotes = []
        for device_id, remote, name, kind in REMOTES:
            learned = keys.get(remote, [])
            learned = sorted({key for key in learned if isinstance(key, str) and KEY_PATTERN.fullmatch(key)}) if isinstance(learned, list) else []
            remotes.append({
                "id": device_id, "name": name, "kind": kind,
                "available": configured and bool(learned),
                "keys": learned if configured else [],
                "reason": reason or (None if learned else "Use the AC controls for this unit" if kind == "ac" else "No stored IR keys for this remote"),
                **({"control": "climate"} if kind == "ac" else {}),
            })
        snapshot = {"remotes": remotes, "observedAt": int(now * 1000),
                    "physicalVerified": False, "readback": False, "backend": backend}
        self.cache = (now, snapshot)
        return snapshot

    def send(self, request):
        if not isinstance(request, dict):
            raise IrError(400, "Invalid IR command")
        device_id, key, request_id = (request.get(name) for name in ("device_id", "key", "request_id"))
        remote = next((item[1] for item in REMOTES if item[0] == device_id), None)
        if (not remote or not isinstance(key, str) or not KEY_PATTERN.fullmatch(key)
                or not isinstance(request_id, str) or not REQUEST_PATTERN.fullmatch(request_id)
                or set(request) != {"device_id", "key", "request_id"}):
            raise IrError(400, "Expected one learned IR key and a unique request_id")
        if not self.lock.acquire(blocking=False):
            raise IrError(409, "An IR command is already in progress; no command was queued")
        try:
            now = self.clock()
            self.results = OrderedDict((identifier, entry) for identifier, entry in self.results.items() if now - entry[0] < 300)
            fingerprint = (device_id, key)
            if request_id in self.results:
                _, previous, result = self.results[request_id]
                if previous != fingerprint:
                    raise IrError(409, "request_id already belongs to another IR command")
            else:
                if len(self.results) >= 256:
                    raise IrError(429, "Too many IR commands; wait before sending another")
                try:
                    response = self.run("send", remote, key)
                    if response.get("ok") is not True or response.get("remote") != remote or response.get("key") != key:
                        raise IrError(502, "IR command not confirmed; physical state is unknown. No automatic retry.")
                    result = {"ok": True, "device_id": device_id, "key": key, "status": "command-accepted", "physicalVerified": False}
                except IrError as error:
                    result = error
                self.results[request_id] = (now, fingerprint, result)
            if isinstance(result, IrError):
                raise result
            return result
        finally:
            self.lock.release()


def load_zigbee():
    """Load the installed LAN implementation without invoking its CLI."""
    file = os.path.expanduser("~/bin/irctl")
    try:
        loader = importlib.machinery.SourceFileLoader("tiller_local_irctl", file)
        module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(module)
        required = ("connect", "ir_command", "send_pulses", "load", "load_refs", "ref_stream", "stream_of")
        if all(callable(getattr(module, name, None)) for name in required) and callable(getattr(getattr(module, "tuyair", None), "decode", None)):
            return module
    except (ImportError, OSError, SyntaxError):
        pass
    return None


def main(args):
    sys.path.insert(0, os.path.expanduser("~/bin"))
    try:
        blaster = importlib.import_module("irblaster")
    except ImportError:
        blaster = None
    try:
        zigbee = None if blaster is not None and blaster.configured() else load_zigbee()
        if args == ["status"]:
            result = local_status(blaster, zigbee)
        elif len(args) == 3 and args[0] == "send":
            result = local_send(blaster, args[1], args[2], zigbee)
        else:
            raise IrError(400, "Expected status or send <remote> <key>")
        print(json.dumps(result))
        return 0
    except Exception:
        print(json.dumps({"error": "Local IR operation not confirmed; no automatic retry"}))
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
