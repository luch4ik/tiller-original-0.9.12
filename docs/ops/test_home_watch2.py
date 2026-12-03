"""home-watch2.py main loop with a fake Smart Life manager (no network, no token)."""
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


def load():
    fake_sdk = types.ModuleType("tuya_sharing")
    fake_sdk.Manager = object
    loader = importlib.machinery.SourceFileLoader("home_watch2_under_test", str(Path(__file__).with_name("home-watch2.py")))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    with patch.dict(sys.modules, tuya_sharing=fake_sdk):
        loader.exec_module(module)
    return module


class FakeManager:
    def __init__(self, connected=True):
        self.device_map = {}
        self.refreshes = 0
        token = types.SimpleNamespace(access_token="a1", refresh_token="r1", expire_time=0, uid="u")
        self.customer_api = types.SimpleNamespace(token_info=token, refresh_access_token_if_need=self.refresh)
        client = types.SimpleNamespace(is_connected=lambda: connected, subscribe=lambda topic: None)
        self.mq = types.SimpleNamespace(client=client, stop=lambda: None, subscribe_topic=lambda dev, local: "t")

    def refresh(self):
        self.refreshes += 1
        if self.refreshes == 2:     # the token came due on the second tick
            self.customer_api.token_info.access_token = "a2"

    def add_device_listener(self, listener):
        pass

    def refresh_mq(self):
        pass


class HomeWatch2Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.w = load()
        for name in ("DB", "FEED_FILE", "HEALTH_FILE", "TOKEN_FILE"):
            patcher = patch.object(self.w, name, os.path.join(self.tmp.name, name.lower()))
            patcher.start()
            self.addCleanup(patcher.stop)
        self.persisted = []
        patcher = patch.object(self.w, "persist_token", lambda m, tr: self.persisted.append(m.customer_api.token_info.access_token))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.now = [1_800_000_000.0]
        patcher = patch.object(self.w.time, "time", lambda: self.now[0])
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(self.w.time, "sleep", lambda s: None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_ticks(self, ticks, step=5.0):
        count = [0]

        def wait(timeout=None):
            count[0] += 1
            self.now[0] += step
            if count[0] > ticks:
                self.w._stop.set()
            return self.w._stop.is_set()
        with patch.object(self.w._stop, "wait", side_effect=wait), patch.object(self.w.signal, "signal", lambda *a: None):
            self.w.main()

    def test_a_refresh_is_persisted_at_once_and_health_is_written(self):
        manager = FakeManager(connected=True)
        with patch.object(self.w, "build_manager", return_value=(manager, {"token_response": {}})):
            self.run_ticks(3)
        self.assertIn("a2", self.persisted[:3])          # persisted on the tick that refreshed
        health = json.load(open(self.w.HEALTH_FILE))
        self.assertTrue(health["mqtt_connected"])
        self.assertEqual(health["rebuild_failures"], 0)
        self.assertNotIn("access", json.dumps(health))    # no token material in the health file

    def test_a_dead_session_exits_instead_of_running_silently(self):
        first = FakeManager(connected=False)
        calls = [0]

        def build():
            calls[0] += 1
            if calls[0] == 1:
                return first, {"token_response": {}}
            raise RuntimeError("network error:(-9999999) sign invalid")
        with patch.object(self.w, "build_manager", side_effect=build):
            with self.assertRaises(SystemExit) as stop:
                self.run_ticks(1000, step=61.0)          # past the 60 s rebuild cooldown each tick
        self.assertEqual(stop.exception.code, 1)
        health = json.load(open(self.w.HEALTH_FILE))
        self.assertEqual(health["rebuild_failures"], self.w.MAX_REBUILD_FAILURES)
        self.assertIn("sign invalid", health["last_error"])


if __name__ == "__main__":
    unittest.main()
