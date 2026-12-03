"""home-lan-watch.py with fake tinytuya/requests (no network, no real keys)."""
import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import home_devices
import lan_address

GW_KEY = "gw-key-0123456789"


class Stop(BaseException):   # escapes the watcher's deliberate catch-all
    pass


def load_watch(tmp):
    os.environ["TILLER_HOME_OUTBOX"] = os.path.join(tmp, "outbox.json")
    os.environ["TILLER_HOME_WATCH_STATUS"] = os.path.join(tmp, "status.json")
    fake_tinytuya = types.ModuleType("tinytuya")
    fake_tinytuya.Device = None            # each test installs its own
    fake_requests = types.ModuleType("requests")
    fake_requests.RequestException = type("RequestException", (Exception,), {})
    fake_requests.Session = None
    path = str(Path(__file__).with_name("home-lan-watch.py"))
    loader = importlib.machinery.SourceFileLoader("home_lan_watch_under_test", path)
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    with patch.dict(sys.modules, tinytuya=fake_tinytuya, requests=fake_requests):
        loader.exec_module(module)
    return module


class Clock:
    def __init__(self):
        self.now = 1_800_000_000.0

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds

    def strftime(self, fmt):
        return "2026-11-28 00:00:00"


class WatchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.config = os.path.join(self.tmp.name, "home-devices.json")
        home_devices.write({"schema": 1, "devices": {
            home_devices.GATEWAY_ID: {"category": "wg2", "key": GW_KEY},
            "000000000000000000000d": {"category": "mcs", "node_id": "0000000000000001", "sub": True,
                                       "name": "Door Sensor", "dps": {"1": "switch", "2": "battery"}},
        }}, self.config)
        for name, value in (("CONFIG", self.config),
                            ("REJECTIONS", os.path.join(self.tmp.name, "key-rejections.json")),
                            ("WATCH_STATUS", os.path.join(self.tmp.name, "status.json"))):
            patcher = patch.object(home_devices, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.w = load_watch(self.tmp.name)
        self.w._registry_mtime = "force reload"
        self.clock = Clock()
        patcher = patch.object(self.w, "time", self.clock)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.logs = []
        patcher = patch.object(self.w, "log", self.logs.append)
        patcher.start()
        self.addCleanup(patcher.stop)
        where = {"ip": "192.0.2.4", "version": 3.5, "source": "cache", "found": True}
        for name, value in (("resolve", lambda *a, **k: dict(where)), ("confirm", lambda *a, **k: dict(where))):
            patcher = patch.object(lan_address, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def install(self, socket_result=True, frames=()):
        test = self
        test.frames = list(frames)

        class Device:
            def __init__(self, dev_id, address=None, local_key=None, version=None, persist=False):
                test.built = (dev_id, address, version)
                self.raw_recv = []

            def set_socketTimeout(self, _s):
                pass

            def _get_socket(self, _renew):
                return socket_result

            def status(self, nowait=False):
                return None

            def heartbeat(self, nowait=False):
                test.beats = getattr(test, "beats", 0) + 1

            def receive(self):
                test.clock.now += 1.0
                if not test.frames:
                    raise Stop()
                frame, echo = test.frames.pop(0)
                self.raw_recv = ["frame"] if echo else []
                return frame

            def close(self):
                pass

        self.w.tinytuya.Device = Device

    def run_listen(self, watch):
        with patch.object(self.w, "wait_for_key", side_effect=Stop):
            try:
                self.w.listen(watch)
            except Stop:
                pass

    def test_classify_failures_but_not_quiet_reads(self):
        c = self.w.classify
        self.assertIsNone(c({"dps": {"1": True}}))
        self.assertIsNone(c(None))
        self.assertIsNone(c({"Err": "902", "Error": "Timeout"}))
        self.assertEqual(c({"Err": "914"}), "key_rejected")
        self.assertEqual(c({"Err": "905"}), "unreachable")
        self.assertEqual(c({"Err": "904"}), "nonfatal:904")

    def test_a_rejected_key_is_a_reported_state_not_a_silent_loop(self):
        self.install(socket_result=914)
        self.run_listen(self.w.GATEWAY)
        self.assertEqual(self.w.GATEWAY.state, "key_rejected")
        self.assertIn("tuya-rekey", self.w.GATEWAY.error)
        self.assertEqual(self.built, (home_devices.GATEWAY_ID, "192.0.2.4", 3.5))
        status = json.load(open(self.w.STATUS_FILE))
        self.assertEqual(status["sessions"]["gateway"]["state"], "key_rejected")
        self.assertNotIn(GW_KEY, json.dumps(status))

    def test_a_recorded_rejection_is_honoured_without_negotiating(self):
        for _ in range(2):      # held from the second failure in a row
            home_devices.mark_rejected(home_devices.GATEWAY_ID, GW_KEY, {"ip": "192.0.2.4", "version": 3.5})
        self.install(socket_result=True)
        self.built = None
        self.run_listen(self.w.GATEWAY)
        self.assertIsNone(self.built)                       # never even opened a socket
        self.assertEqual(self.w.GATEWAY.state, "key_rejected")

    def test_curtain_values_are_published_for_homectl(self):
        self.w._quiet_until = 0
        self.w.handle_curtain_payload({"dps": {"1": "stop", "2": 100}})
        self.w.CURTAIN2.state = "listening"
        self.assertEqual(self.w.CURTAIN2.describe()["status"], {"control": "stop", "percent_control": 100})

    def test_gateway_tuples_are_unwrapped(self):
        child = types.SimpleNamespace(cid="0000000000000009")
        self.assertEqual(self.w.unwrap((child, {"dps": {"1": True}})), {"dps": {"1": True}, "cid": "0000000000000009"})
        self.assertEqual(self.w.unwrap({"dps": {}}), {"dps": {}})

    def test_an_unusable_frame_does_not_end_a_live_session(self):
        frames = [({"Err": "904", "Error": "Unexpected Payload from Device"}, True)] + [(None, True)] * 30
        self.install(frames=frames)
        self.run_listen(self.w.GATEWAY)
        self.assertEqual(self.w.GATEWAY.state, "listening")
        self.assertTrue(any("ignoring an unusable frame (Err 904)" in line for line in self.logs))

    def test_error_frame_mid_session_ends_the_session(self):
        self.install(frames=[(None, True), ({"Err": "914", "Error": "Check device key or version"}, False)])
        self.run_listen(self.w.GATEWAY)
        self.assertEqual(self.w.GATEWAY.state, "key_rejected")

    def test_heartbeat_echoes_keep_a_quiet_session_alive_and_silence_rebuilds_it(self):
        self.install(frames=[(None, True)] * 60)        # 60 s of nothing but echoes
        self.run_listen(self.w.GATEWAY)
        self.assertEqual(self.w.GATEWAY.state, "listening")
        self.install(frames=[(None, False)] * 60)       # 60 s of true silence
        self.run_listen(self.w.GATEWAY)
        self.assertIn("gateway: reconnecting (silent)", self.logs)

    def test_pushes_become_feed_records_with_owner_names_and_codes(self):
        self.w._quiet_until = 0
        self.w.handle_gateway_payload({"data": {"cid": "0000000000000009", "dps": {"2": True}}})
        self.w.handle_gateway_payload({"cid": "0000000000000001", "dps": {"1": True, "2": 90}})
        self.w.handle_gateway_payload({"cid": home_devices.IR_BLASTER_NODE, "dps": {"201": "x"}})
        self.w.handle_gateway_payload({"cid": "unknown-node", "dps": {"1": True}})
        rows = [(r["deviceId"], r["name"], r["code"], r["value"]) for r in self.w._records]
        self.assertEqual(rows, [
            ("000000000000000000000f", "living room", "switch_2", True),
            ("000000000000000000000d", "Door Sensor", "switch", True),
            ("000000000000000000000d", "Door Sensor", "battery", 90),
        ])

    def test_unmapped_sensor_datapoints_keep_a_neutral_name(self):
        self.w._quiet_until = 0
        self.w.handle_gateway_payload({"cid": "0000000000000002", "dps": {"1": "pir"}})
        self.assertEqual(self.w._records[-1]["code"], "dp_1")

    def test_connect_time_status_dump_is_not_an_event(self):
        self.w._quiet_until = self.clock.now + 3
        self.w.handle_gateway_payload({"cid": "0000000000000009", "dps": {"1": True}})
        self.assertEqual(self.w._records, [])

    def test_upload_carries_session_health_and_no_key(self):
        sent = []

        class Session:
            trust_env = True

            def put(self, url, data=None, timeout=None, headers=None):
                sent.append((url, json.loads(data), self.trust_env))
                raise Stop()

        self.w.requests.Session = Session
        with patch.object(self.w, "env_value", return_value="upload-token"):
            self.w._dirty.set()
            with self.assertRaises(Stop):
                self.w.uploader()
        url, body, trust_env = sent[0]
        self.assertEqual(url, "https://hermes.example.invalid/up/home-lan-events.json")
        self.assertFalse(trust_env)                     # never through the shell's flaky proxy
        self.assertIn("gateway", body["sessions"])
        self.assertEqual(body["config"]["state"], "ok")
        self.assertNotIn(GW_KEY, json.dumps(body))


if __name__ == "__main__":
    unittest.main()
