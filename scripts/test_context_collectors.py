"""Offline collector regression tests. No router login or device traffic."""
import ast
import json
import os
from pathlib import Path
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]


def load_functions(relative, names, namespace):
    tree = ast.parse((ROOT / relative).read_text())
    nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
    exec(compile(ast.Module(body=nodes, type_ignores=[]), relative, "exec"), namespace)
    return namespace


class ContextCollectorsTest(unittest.TestCase):
    def test_uploader_retries_without_new_home_event(self):
        import threading
        from types import SimpleNamespace
        class StopLoop(Exception):
            pass
        dirty=threading.Event();dirty.set()
        calls=[];persisted=[];delays=[]
        class Session:
            def put(self, *args, **kwargs):
                calls.append(json.loads(kwargs["data"]))
                return SimpleNamespace(status_code=503 if len(calls)==1 else 200)
        def sleep(delay):
            delays.append(delay)
            if len(calls)==2:
                raise StopLoop()
        ns=load_functions("docs/ops/home-lan-watch.py", {"uploader"}, {
            "json":json,"time":SimpleNamespace(time=time.time,monotonic=time.monotonic,sleep=sleep),
            "requests":SimpleNamespace(Session=Session,RequestException=OSError),
            "_dirty":dirty,"_lock":threading.Lock(),"_seq":1,"_records":[],
            "upload_key":lambda:"fixture","FEED_URL":"https://example.invalid",
            "persist_records":lambda:persisted.append(True)})
        with self.assertRaises(StopLoop):ns["uploader"]()
        self.assertEqual(len(calls),2)
        self.assertEqual(len(persisted),2)
        self.assertEqual(calls[1]["seq"],calls[0]["seq"]+1)
        self.assertIsNone(calls[1]["last_observed_at"])
        self.assertIn(1.0,delays)

    def test_passive_home_reads_do_not_wake_cloud_poller(self):
        import threading
        ns = load_functions("docs/ops/relay-tuya-bridge.py", {"events_since"},
                            {"time": time, "_events_lock": threading.Lock(),
                             "_events": [{"id": 3}], "_last_event_id": 3,
                             "_last_demand": 0, "_last_cycle_end": 0,
                             "_poll_wake": threading.Event(), "DEMAND_WINDOW": 300})
        self.assertEqual(ns["events_since"](0, demand=False)["events"], [{"id": 3}])
        self.assertEqual(ns["_last_demand"], 0)
        self.assertFalse(ns["_poll_wake"].is_set())
        self.assertTrue(ns["events_since"](0)["polling"])
        self.assertTrue(ns["_poll_wake"].is_set())

    def test_router_upload_does_not_mask_stale_sample(self):
        with tempfile.TemporaryDirectory() as directory:
            feed = Path(directory) / "router.json"
            ns = load_functions("docs/ops/relay-tuya-bridge.py", {"router_blob"},
                                {"os": os, "json": json, "time": time, "ROUTER_FEED_FILE": str(feed)})
            for sample, expected in [(None, False), (time.time()-3600, False), (time.time()+3600, False), (time.time()-10, True)]:
                feed.write_text(json.dumps({"observed_at": sample}))
                self.assertEqual(ns["router_blob"]()["ok"], expected)

    def test_home_replay_round_trip_and_retention(self):
        import threading
        with tempfile.TemporaryDirectory() as directory:
            ns = load_functions("docs/ops/home-lan-watch.py", {"persist_records", "restore_records"},
                                {"os": os, "json": json, "time": time, "STATE_FILE": str(Path(directory)/"outbox.json"),
                                 "_seq": 4, "_records": [{"ts": int(time.time()*1000), "deviceId": "fixture"}],
                                 "_dirty": threading.Event(), "ROLLING": 100})
            ns["persist_records"]()
            self.assertEqual(os.stat(ns["STATE_FILE"]).st_mode & 0o777, 0o600)
            ns["_records"] = []
            ns["restore_records"]()
            self.assertEqual(len(ns["_records"]), 1)
            self.assertTrue(ns["_dirty"].is_set())
            ns["_records"] = [{"ts": 1}]
            ns["persist_records"](); ns["_records"] = []; ns["restore_records"]()
            self.assertEqual(ns["_records"], [])


if __name__ == "__main__":
    unittest.main()
