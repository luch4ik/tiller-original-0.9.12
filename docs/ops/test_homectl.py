"""homectl against a fake tinytuya house (no network, no real keys)."""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import home_devices
import lan_address

GW_KEY = "gw-key-0123456789"          # fake, 16+ chars like a real local key
CURTAIN_KEY = "curtain-key-98765"


def load_homectl():
    path = str(Path(__file__).with_name("homectl"))
    loader = importlib.machinery.SourceFileLoader("homectl_under_test", path)
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


class World:
    """What the house really is right now."""

    def __init__(self):
        self.gw = {"ip": "192.0.2.4", "version": 3.5, "key": GW_KEY}
        self.curtain = {"ip": "192.0.2.5", "version": 3.4, "key": CURTAIN_KEY}
        self.nodes = {node: {"1": False, "2": False} for node, *_ in home_devices.SWITCHES.values()}
        self.nodes[home_devices.KITCHEN_CURTAIN_NODE] = {"1": False, "2": False, "14": "memory"}
        self.offline = set(home_devices.SENSOR_NODES)   # sensors sleep
        self.flaky = {}                                   # device id -> handshakes that fail with 914 first
        self.handshakes = []
        self.curtain_dps = {"1": "stop", "2": 40, "3": "start"}
        self.writes = []


class FakeTinytuya:
    def __init__(self, world):
        self.world = world
        test = self

        class Device:
            def __init__(self, dev_id, address=None, local_key=None, version=None, persist=False,
                         cid=None, parent=None):
                self.id, self.address, self.key, self.version = dev_id, address, local_key, version
                self.cid, self.parent = cid, parent
                self.connected = False

            def set_socketTimeout(self, _seconds):
                pass

            def close(self):
                self.connected = False

            def _endpoint(self):
                return test.world.gw if self.id == home_devices.GATEWAY_ID else test.world.curtain

            def _get_socket(self, _renew):
                where = self._endpoint()
                test.world.handshakes.append(self.id)
                if self.address != where["ip"]:
                    return 905
                if test.world.flaky.get(self.id, 0) > 0:
                    test.world.flaky[self.id] -= 1
                    return 914
                if self.key != where["key"] or float(self.version) != where["version"]:
                    return 914
                self.connected = True
                return True

            def status(self):
                if self.parent is not None:
                    if not self.parent.connected:
                        return {"Error": "Network Error: Device Unreachable", "Err": "905"}
                    if self.cid in test.world.offline:
                        return {"Error": "Timeout Waiting for Device", "Err": "902"}
                    return {"dps": dict(test.world.nodes[self.cid])}
                result = self._get_socket(False)
                if result is not True:
                    return {"Error": "x", "Err": str(result)}
                return {"dps": dict(test.world.curtain_dps)}

            def set_value(self, dp, value):
                if self.parent is not None:
                    if not self.parent.connected:
                        return {"Error": "x", "Err": "905"}
                    test.world.writes.append((self.cid, dp, value))
                    test.world.nodes[self.cid][str(dp)] = value
                    return {"dps": {str(dp): value}}
                result = self._get_socket(False)
                if result is not True:
                    return {"Error": "x", "Err": str(result)}
                test.world.writes.append(("curtain2", dp, value))
                return {"dps": {str(dp): value}}

        self.Device = Device


class HomectlTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.config = os.path.join(self.tmp.name, "home-devices.json")
        home_devices.write({"schema": 1, "devices": {
            home_devices.GATEWAY_ID: {"category": "wg2", "key": GW_KEY, "name": "Home"},
            home_devices.CURTAIN2_ID: {"category": "clkg", "key": CURTAIN_KEY, "name": "1 Curtain switch 2.4G"},
        }}, self.config)
        self.watch_status = os.path.join(self.tmp.name, "watch-status.json")
        for name, value in (("CONFIG", self.config),
                            ("REJECTIONS", os.path.join(self.tmp.name, "key-rejections.json")),
                            ("WATCH_STATUS", self.watch_status)):
            patcher = patch.object(home_devices, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = patch("time.sleep", lambda _seconds: None)   # retries and verify pauses
        patcher.start()
        self.addCleanup(patcher.stop)
        self.world = World()
        self.homectl = load_homectl()
        self.homectl._tinytuya = FakeTinytuya(self.world)
        # Where lan_address believes devices are (the cache); confirm() = a fresh scan.
        self.believed = {home_devices.GATEWAY_ID: dict(self.world.gw), home_devices.CURTAIN2_ID: dict(self.world.curtain)}
        self.confirms = []

        def resolve(device, scan=True, seconds=None, force=False):
            if force:
                return confirm(device)
            row = self.believed.get(device["id"])
            if not row:
                return {"ip": device.get("ip"), "version": device.get("version"), "source": "none", "found": False}
            return {"ip": row["ip"], "version": row["version"], "source": "cache", "found": True}

        def confirm(device, seconds=None):
            self.confirms.append(device["id"])
            real = self.world.gw if device["id"] == home_devices.GATEWAY_ID else self.world.curtain
            if real.get("gone"):
                return {"ip": None, "version": None, "source": "none", "found": False}
            return {"ip": real["ip"], "version": real["version"], "source": "scan", "found": True}

        for name, fn in (("resolve", resolve), ("confirm", confirm)):
            patcher = patch.object(lan_address, name, fn)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = self.homectl.main(list(args))
        for stream in (out.getvalue(), err.getvalue()):
            self.assertNotIn(GW_KEY, stream)
            self.assertNotIn(CURTAIN_KEY, stream)
        return code, out.getvalue(), err.getvalue()

    def test_status_json_on_a_healthy_house(self):
        self.world.nodes["0000000000000009"]["1"] = True
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(code, 0)
        self.assertTrue(body["ok"])
        self.assertEqual(body["targets"]["kitchen"], {"device_id": "000000000000000000000f", "code": "switch_1",
                                                      "label": "Kitchen", "state": "on", "reason": None})
        self.assertEqual(body["targets"]["livingroom"]["state"], "off")
        self.assertEqual(body["devices"]["000000000000000000000f"]["status"], {"switch_1": True, "switch_2": False})
        self.assertEqual(body["devices"][home_devices.CURTAIN2_ID]["status"],
                         {"control": "stop", "percent_control": 40, "cur_calibration": "start"})
        self.assertEqual(body["devices"]["000000000000000000000d"]["state"], "asleep")
        self.assertEqual(body["gateway"]["state"], "ok")
        self.assertEqual(body["gateway"]["protocol"], 3.5)

    def test_rejected_key_is_reported_house_wide_after_confirming_the_address(self):
        self.world.gw["key"] = "repaired-new-key!"
        self.world.curtain["key"] = "repaired-key-two!"
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(code, self.homectl.EXIT_KEY)
        self.assertEqual(body["reason"], "key_rejected")
        self.assertEqual(body["gateway"]["state"], "key_rejected")
        self.assertEqual(body["curtain2"]["state"], "key_rejected")
        self.assertEqual({row["state"] for row in body["devices"].values()}, {"key_rejected"})
        self.assertEqual(body["targets"]["bathroom"]["reason"], "key_rejected")
        self.assertIn(home_devices.GATEWAY_ID, self.confirms)   # an address reuse was ruled out first

    def test_text_status_keeps_the_bridge_format(self):
        self.world.gw["key"] = "repaired-new-key!"
        code, out, _ = self.run_cli("status")
        self.assertEqual(code, self.homectl.EXIT_KEY)
        lines = out.strip().splitlines()
        self.assertEqual(len(lines), len(home_devices.SWITCHES))
        self.assertTrue(all(line.split()[1] == "?" and "(key_rejected)" in line for line in lines))
        self.world.gw["key"] = GW_KEY
        home_devices.clear_rejected(home_devices.GATEWAY_ID)   # (a rejection would otherwise hold for 6 h)
        code, out, _ = self.run_cli("status")
        self.assertEqual(code, 0)
        states = {line.split()[0]: line.split()[1] for line in out.strip().splitlines()}
        self.assertEqual(states["kitchen"], "off")

    def test_a_rejected_key_is_not_renegotiated_until_the_key_changes(self):
        negotiations = []
        device_class = self.homectl._tinytuya.Device
        original = device_class._get_socket

        def counting(device, renew):
            negotiations.append(device.id)
            return original(device, renew)

        device_class._get_socket = counting
        self.world.gw["key"] = "repaired-new-key!"
        self.world.curtain["key"] = "repaired-key-two!"
        self.run_cli("status", "--json")                     # a suspicion: nothing held back yet
        self.run_cli("status", "--json")                     # the second in a row starts the backoff
        first = len(negotiations)
        self.assertGreater(first, 0)
        code, out, _ = self.run_cli("status", "--json")      # the bridge polls every minute
        body = json.loads(out)
        self.assertEqual(len(negotiations), first)           # no new negotiation (tinytuya #581)
        self.assertEqual((code, body["gateway"]["state"]), (self.homectl.EXIT_KEY, "key_rejected"))
        self.assertIn("retry_after", body["gateway"])
        # tuya-rekey writes the new keys: a new fingerprint is tried at once
        home_devices.write({"schema": 1, "devices": {
            home_devices.GATEWAY_ID: {"category": "wg2", "key": "repaired-new-key!"},
            home_devices.CURTAIN2_ID: {"category": "clkg", "key": "repaired-key-two!"},
        }}, self.config)
        code, out, _ = self.run_cli("status", "--json")
        self.assertEqual(code, 0)
        self.assertGreater(len(negotiations), first)

    def watcher(self, curtain_state="listening", status=None):
        import time
        now = time.time()
        with open(self.watch_status, "w") as handle:
            json.dump({"updated_at": int(now * 1000), "sessions": {
                "gateway": {"state": "listening", "since": int((now + 1) * 1000)},
                "curtain2": {"state": curtain_state, "since": int((now + 1) * 1000), "ip": "192.0.2.5",
                             "protocol": 3.4, **({"status": status} if status else {})}}}, handle)

    def test_one_failed_handshake_is_retried_not_believed(self):
        self.world.flaky[home_devices.GATEWAY_ID] = 1
        code, out, _ = self.run_cli("status", "--json")
        self.assertEqual((code, json.loads(out)["gateway"]["state"]), (0, "ok"))
        self.assertIsNone(home_devices.rejected(home_devices.GATEWAY_ID, GW_KEY))

    def test_a_key_the_watcher_holds_a_session_with_is_never_locked_out(self):
        self.watcher(status=None)                          # the watcher is connected; no values exported
        self.world.flaky[home_devices.CURTAIN2_ID] = 9     # every second connection's handshake fails
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(body["devices"][home_devices.CURTAIN2_ID]["state"], "busy")
        self.assertIsNone(home_devices.rejected(home_devices.CURTAIN2_ID, CURTAIN_KEY))
        self.assertEqual(code, self.homectl.EXIT_NO_REPLY)

    def test_the_wifi_curtain_is_read_from_the_watcher_without_a_second_connection(self):
        self.watcher(status={"control": "stop", "percent_control": 100})
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual(body["devices"][home_devices.CURTAIN2_ID],
                         {"state": "ok", "via": "watcher", "status": {"control": "stop", "percent_control": 100}})
        self.assertNotIn(home_devices.CURTAIN2_ID, self.world.handshakes)

    def test_rejection_backoff_escalates(self):
        import time
        home_devices.mark_rejected("dev", "k" * 16)
        self.assertIsNone(home_devices.rejected("dev", "k" * 16))       # one failure is a suspicion
        home_devices.mark_rejected("dev", "k" * 16)
        second = home_devices._rejections()["dev"]
        home_devices.mark_rejected("dev", "k" * 16)
        third = home_devices._rejections()["dev"]
        self.assertAlmostEqual(second["until"] - second["at"], 600, delta=1)
        self.assertAlmostEqual(third["until"] - third["at"], 1800, delta=1)
        self.assertIsNotNone(home_devices.rejected("dev", "k" * 16))
        self.assertIsNone(home_devices.rejected("dev", "k" * 16, now=time.time() + 1801))
        self.assertIsNone(home_devices.rejected("dev", "other-key-123456"))   # a new key is tried at once

    def test_gateway_key_may_come_from_a_sub_device_row(self):
        home_devices.write({"schema": 1, "devices": {
            home_devices.GATEWAY_ID: {"category": "wg2", "name": "Home"},          # listed without a key
            "000000000000000000000f": {"category": "kg", "sub": True, "node_id": "0000000000000009", "key": GW_KEY},
            home_devices.CURTAIN2_ID: {"category": "clkg", "key": CURTAIN_KEY},
        }}, self.config)
        code, out, _ = self.run_cli("status", "--json")
        self.assertEqual((code, json.loads(out)["gateway"]["state"]), (0, "ok"))

    def test_a_dhcp_move_is_followed_with_the_new_protocol_version(self):
        self.believed[home_devices.GATEWAY_ID] = {"ip": "10.0.0.2", "version": 3.4}   # stale cache
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual((body["gateway"]["ip"], body["gateway"]["protocol"]), ("192.0.2.4", 3.5))

    def test_unreachable_gateway_and_missing_curtain(self):
        self.world.gw["ip"] = "192.168.1.250"
        self.world.gw["gone"] = True
        self.world.curtain["ip"] = "192.168.1.251"
        self.world.curtain["gone"] = True
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(code, self.homectl.EXIT_UNREACHABLE)
        self.assertEqual(body["gateway"]["state"], "gateway_unreachable")
        self.assertEqual(body["devices"][home_devices.CURTAIN2_ID]["state"], "not_found")

    def test_one_silent_module_is_device_offline_not_a_house_failure(self):
        self.world.offline.add("0000000000000005")    # Outside
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(body["devices"]["0000000000000000000013"]["state"], "device_offline")
        self.assertEqual(body["targets"]["outside"]["reason"], "device_offline")
        self.assertEqual(body["devices"]["000000000000000000000f"]["state"], "ok")
        self.assertEqual(code, self.homectl.EXIT_NO_REPLY)

    def test_a_full_listing_decides_which_targets_exist(self):
        devices = {home_devices.GATEWAY_ID: {"category": "wg2", "key": GW_KEY},
                   home_devices.CURTAIN2_ID: {"category": "clkg", "key": CURTAIN_KEY}}
        for node, (dps, name) in {"0000000000000009": ({"1": "switch_1", "2": "switch_2"}, "Main light"),
                                  "0000000000000007": ({"1": "switch_1"}, "Garden"),
                                  "0000000000000005": ({"1": "switch_1", "7": "countdown_1"}, "Outside"),
                                  "a4c138ffffffff01": ({"1": "switch_1", "2": "switch_2"}, "Porch & Gate")}.items():
            devices["dev" + node] = {"category": "kg", "sub": True, "node_id": node, "key": GW_KEY,
                                     "name": name, "dps": dps}
        self.world.nodes["a4c138ffffffff01"] = {"1": True, "2": False}
        home_devices.write({"schema": 1, "source": "smart-life-sharing (tuya-rekey)", "devices": devices}, self.config)
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(sorted(body["targets"]), ["garden", "kitchen", "livingroom", "outside",
                                                   "porchgate1", "porchgate2"])
        self.assertEqual(body["targets"]["porchgate1"]["label"], "Porch & Gate 1")
        self.assertEqual(body["targets"]["porchgate1"]["state"], "on")
        self.assertNotIn("000000000000000000000d", body["devices"])     # sensors gone from the account
        self.assertEqual(self.run_cli("on", "parking")[1].strip(), "garden -> ON")    # old name still works
        self.assertEqual(self.run_cli("status", "outside2")[0], 0)                     # alias of the new module

    def test_targets_map_needs_no_device(self):
        self.homectl._tinytuya = None          # any device access would raise
        code, out, _ = self.run_cli("targets", "--json")
        body = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual(body["targets"]["bathroom"], {"device_id": "000000000000000000000c", "code": "switch_2",
                                                       "label": "Bathroom", "node": "0000000000000008"})
        self.assertEqual((body["kitchen_curtain"], body["curtain2"]), ("0000000000000000000015", home_devices.CURTAIN2_ID))

    def test_switch_write_is_verified(self):
        code, out, _ = self.run_cli("on", "bath")
        self.assertEqual((code, out.strip()), (0, "bathroom -> ON"))
        self.assertEqual(self.world.writes, [("0000000000000008", 2, True)])

    def test_switch_write_with_a_rejected_key_fails_fast_with_its_reason(self):
        self.world.gw["key"] = "repaired-new-key!"
        code, _, err = self.run_cli("off", "kitchen")
        self.assertEqual(code, self.homectl.EXIT_KEY)
        self.assertIn("[key_rejected]", err)
        self.assertEqual(self.world.writes, [])

    def test_kitchen_curtain_relays_are_interlocked(self):
        node = home_devices.KITCHEN_CURTAIN_NODE
        for action, expected in (("open", [(node, 1, False), (node, 2, True)]),
                                 ("close", [(node, 2, False), (node, 1, True)]),
                                 ("stop", [(node, 2, False), (node, 1, False)])):
            self.world.writes.clear()
            code, _, _ = self.run_cli("curtain", action)
            self.assertEqual(code, 0)
            self.assertEqual(self.world.writes, expected, action)

    def test_wifi_curtain_commands(self):
        self.assertEqual(self.run_cli("curtain2", "close")[0], 0)
        self.assertEqual(self.run_cli("curtain2", "pct", "30")[0], 0)
        self.assertEqual(self.world.writes, [("curtain2", 1, "close"), ("curtain2", 2, 30)])
        self.assertEqual(self.run_cli("curtain2", "pct", "130")[0], self.homectl.EXIT_USAGE)

    def test_missing_key_file_is_named_without_guessing(self):
        os.remove(self.config)
        code, out, _ = self.run_cli("status", "--json")
        body = json.loads(out)
        self.assertEqual(body["config"]["state"], "missing")
        self.assertEqual(body["reason"], "config_missing")
        self.assertEqual(code, self.homectl.EXIT_DEVICE)


if __name__ == "__main__":
    unittest.main()
