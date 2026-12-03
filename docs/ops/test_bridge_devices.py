"""relay-tuya-bridge LAN snapshot v2 (no network, no partsbox, no real keys)."""
import importlib.machinery
import importlib.util
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

MAIN = "000000000000000000000f"
BATH = "000000000000000000000c"
PARK = "0000000000000000000017"
KITCHEN_CURTAIN = "0000000000000000000015"
CURTAIN2 = "0000000000000000000010"
DOOR = "000000000000000000000d"
GATEWAY = "000000000000000000000e"


def load_bridge():
    loader = importlib.machinery.SourceFileLoader("bridge_devices_under_test",
                                                  str(Path(__file__).with_name("relay-tuya-bridge.py")))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    with patch("sys.argv", ["relay-tuya-bridge.py"]):
        loader.exec_module(module)
    return module


def homectl_read(gateway="ok", overrides=None):
    """A `homectl status --json` body."""
    def row(state, status=None, via="gateway"):
        return {"state": state, "status": status or {}, "via": via}
    ok = gateway == "ok"
    devices = {
        MAIN: row("ok" if ok else gateway, {"switch_1": True, "switch_2": False} if ok else None),
        BATH: row("ok" if ok else gateway, {"switch_1": False, "switch_2": False} if ok else None),
        PARK: row("ok" if ok else gateway, {"switch_1": False} if ok else None),
        KITCHEN_CURTAIN: row("ok" if ok else gateway, {"switch_1": False, "switch_2": False, "relay_status": "memory"} if ok else None),
        CURTAIN2: row("ok" if ok else gateway, {"control": "stop", "percent_control": 40} if ok else None, "direct"),
        DOOR: {**row("asleep" if ok else gateway), "sleepy": True},
    }
    devices.update(overrides or {})
    targets = {"kitchen": {"device_id": MAIN, "code": "switch_1", "label": "Kitchen"},
               "livingroom": {"device_id": MAIN, "code": "switch_2", "label": "Living room"},
               "laundry": {"device_id": BATH, "code": "switch_1", "label": "Laundry"},
               "bathroom": {"device_id": BATH, "code": "switch_2", "label": "Bathroom"},
               "garden": {"device_id": PARK, "code": "switch_1", "label": "Garden"}}
    return {"schema": 1, "ok": ok, "reason": None if ok else gateway, "devices": devices, "targets": targets,
            "gateway": {"id": GATEWAY, "ip": "192.0.2.4", "protocol": 3.5, "state": gateway},
            "curtain2": {"id": CURTAIN2, "state": gateway if not ok else "ok"}}


INVENTORY_ROWS = [
    {"id": GATEWAY, "name": "Home", "category": "wg2", "sub": False},
    {"id": MAIN, "name": "Main light", "category": "kg", "sub": True, "node_id": "0000000000000009"},
    {"id": BATH, "name": "bathroom & laundry", "category": "kg", "sub": True, "node_id": "0000000000000008"},
    {"id": PARK, "name": "1CH Zigbee Switch Module", "category": "tdq", "sub": True, "node_id": "0000000000000007"},
    {"id": KITCHEN_CURTAIN, "name": "Kitchen curtain", "category": "kg", "sub": True, "node_id": "0000000000000006"},
    {"id": CURTAIN2, "name": "1 Curtain switch 2.4G", "category": "clkg", "sub": False},
    {"id": DOOR, "name": "Door Sensor", "category": "mcs", "sub": True, "node_id": "0000000000000001"},
]


class BridgeDevicesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.b = load_bridge()
        paths = {name: os.path.join(self.tmp.name, name.lower()) for name in
                 ("INVENTORY_FILE", "LAN_FEED_FILE", "LAN_HEALTH_FILE", "SNAPSHOT_FILE", "EVENTS_DB",
                  "ROUTER_FEED_FILE")}
        for name, value in paths.items():
            patcher = patch.object(self.b, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.paths = paths
        self.b._db = None
        self.b._inventory_cache = (None, None)
        patcher = patch.object(self.b, "CLOUD", False)      # the service runs with TUYA_CLOUD=0
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(self.b, "ir_keys", return_value={})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.read = homectl_read()
        self.reads = []

        def lan_status_json(sensors=True):
            self.reads.append(sensors)
            return (json.loads(json.dumps(self.read)), None) if self.read is not None else (None, "hub_unreachable")
        patcher = patch.object(self.b, "lan_status_json", side_effect=lan_status_json)
        patcher.start()
        self.addCleanup(patcher.stop)

    def inventory(self, rows=INVENTORY_ROWS):
        with open(self.paths["INVENTORY_FILE"], "w") as handle:
            json.dump({"devices": rows}, handle)

    def feed(self, gateway="listening", age_s=10):
        with open(self.paths["LAN_FEED_FILE"], "w") as handle:
            json.dump({"heartbeat_at": int((time.time() - age_s) * 1000), "records": [],
                       "sessions": {"gateway": {"state": gateway}}}, handle)

    def rows(self, previous=()):
        rows, summary = self.b.build_lan_snapshot(list(previous))
        return {row["id"]: row for row in rows}, summary

    def test_healthy_house_rows(self):
        self.inventory()
        self.feed()
        rows, summary = self.rows()
        main = rows[MAIN]
        self.assertTrue(main["online"])
        self.assertEqual((main["kind"], main["power"], main["source"], main["availability"]), ("switch", "on", "lan", "online"))
        self.assertEqual(main["gangs"], [{"code": "switch_1", "name": "Kitchen"}, {"code": "switch_2", "name": "Living room"}])
        self.assertEqual(main["controls"][1], {"code": "switch_2", "type": "bool", "label": "Living room"})
        self.assertTrue(main["controllable"])
        self.assertEqual(rows[BATH]["gangs"][1], {"code": "switch_2", "name": "Bathroom"})
        self.assertEqual((rows[PARK]["name"], rows[PARK]["tuyaName"]), ("Garden", "1CH Zigbee Switch Module"))
        self.assertEqual(rows[PARK]["gangs"], [{"code": "switch_1", "name": "Garden"}])
        self.assertEqual(rows[KITCHEN_CURTAIN]["kind"], "curtain")
        self.assertEqual([c["code"] for c in rows[KITCHEN_CURTAIN]["controls"]], ["control"])
        self.assertEqual(rows[CURTAIN2]["name"], "Curtain 2")
        self.assertEqual([c["code"] for c in rows[CURTAIN2]["controls"]], ["control", "percent_control"])
        gateway = rows[GATEWAY]
        self.assertEqual((gateway["name"], gateway["kind"], gateway["online"], gateway["power"]), ("Zigbee gateway", "gateway", True, None))
        self.assertEqual(gateway["controls"], [])
        self.assertFalse(gateway["controllable"])
        self.assertEqual(gateway["lan"], {"ip": "192.0.2.4", "protocol": 3.5})
        self.assertEqual((summary["state"], summary["reason"], summary["rekeyNeeded"]), ("ok", None, False))
        for row in rows.values():
            self.assertIsInstance(row["name"], str)   # the web client crashes on anything else

    def test_rejected_key_says_so_per_row_and_once_for_the_house(self):
        self.inventory()
        self.feed(gateway="key_rejected")
        self.b.note_values(BATH, {"switch_1": True, "switch_2": True}, 1794931424000)
        self.read = homectl_read(gateway="key_rejected")
        rows, summary = self.rows()
        bath = rows[BATH]
        self.assertFalse(bath["online"])
        self.assertEqual(bath["status"], {})
        self.assertEqual((bath["availability"], bath["reason"]), ("unknown", "key_rejected"))
        self.assertIn("re-key", bath["reasonText"])
        self.assertFalse(bath["controllable"])
        self.assertEqual(bath["lastKnown"], {"status": {"switch_1": True, "switch_2": True}, "at": 1794931424000})
        self.assertEqual(bath["lastSeenAt"], 1794931424000)
        self.assertTrue(bath["stale"])
        self.assertEqual(bath["gangs"][0]["name"], "Laundry")         # still labelled while dark
        self.assertEqual(rows[DOOR]["reason"], "key_rejected")
        self.assertEqual(rows[GATEWAY]["reason"], "key_rejected")
        self.assertEqual((summary["state"], summary["reason"], summary["rekeyNeeded"]), ("down", "key_rejected", True))
        self.assertEqual(summary["gateway"]["state"], "key_rejected")

    def test_hub_unreachable(self):
        self.inventory()
        self.read = None
        rows, summary = self.rows()
        self.assertEqual({row["reason"] for row in rows.values()}, {"hub_unreachable"})
        self.assertEqual((summary["state"], summary["hub"]["state"]), ("down", "unreachable"))

    def test_one_offline_module_is_offline_not_unknown(self):
        self.inventory()
        self.read = homectl_read(overrides={PARK: {"state": "device_offline", "status": {}}})
        rows, summary = self.rows()
        self.assertEqual((rows[PARK]["availability"], rows[PARK]["reason"]), ("offline", "device_offline"))
        self.assertTrue(rows[MAIN]["online"])
        self.assertEqual((summary["state"], summary["reason"]), ("degraded", "device_offline"))

    def test_door_sensor_from_the_live_feed_with_normalised_codes(self):
        self.inventory()
        self.feed(gateway="listening")
        self.b.note_values(DOOR, {"switch": False, "battery": 90}, int(time.time() * 1000) - 60_000)
        rows, _ = self.rows()
        door = rows[DOOR]
        self.assertTrue(door["online"])
        self.assertEqual(door["status"], {"doorcontact_state": False, "battery_percentage": 90})
        self.assertNotIn("switch", door["status"])     # v1 clients would draw a toggle for it
        self.assertEqual((door["kind"], door["source"], door["power"], door["controllable"]), ("door_sensor", "lan_push", None, False))
        self.feed(gateway="reconnecting")
        rows, _ = self.rows()
        self.assertEqual((rows[DOOR]["online"], rows[DOOR]["reason"]), (False, "feed_down"))
        self.assertEqual(rows[DOOR]["lastKnown"]["status"], {"doorcontact_state": False, "battery_percentage": 90})

    def test_without_a_fresh_inventory_the_persisted_rows_name_the_house(self):
        previous = [{"id": MAIN, "name": "Main light", "category": "kg", "online": False, "status": {}},
                    {"id": "0000000000000000000014", "name": "Motion Sensor", "category": "pir"}]
        self.feed(gateway="listening")
        rows, _ = self.rows(previous)
        self.assertEqual(set(rows), {MAIN, "0000000000000000000014"})
        self.assertEqual(rows["0000000000000000000014"]["kind"], "motion_sensor")

    def test_fresh_inventory_drops_removed_devices_and_follows_new_ids(self):
        new_park = "bfnewnewnewnewnewnew01"
        self.inventory([{"id": new_park, "name": "Garden", "category": "tdq", "sub": True, "node_id": "0000000000000007"}])
        self.read = homectl_read(overrides={new_park: {"state": "ok", "status": {"switch_1": True}}})
        self.read["targets"]["garden"]["device_id"] = new_park
        rows, _ = self.rows([{"id": DOOR, "name": "Door Sensor", "category": "mcs"}])
        self.assertEqual(set(rows), {new_park})                       # the door sensor left the account
        self.assertEqual(rows[new_park]["name"], "Garden")             # the owner's new name
        self.assertEqual(rows[new_park]["gangs"], [{"code": "switch_1", "name": "Garden"}])
        self.assertTrue(rows[new_park]["online"])

    def test_ir_remotes_keep_their_ids_through_a_re_pair(self):
        self.inventory(INVENTORY_ROWS + [{"id": "bf7b822ed9ae36d263o7vl", "name": "Air living room",
                                          "category": "infrared_ac", "sub": True}])
        with patch.object(self.b, "ir_keys", return_value={"ac": ["power"], "audio": ["mute"]}):
            rows, _ = self.rows([{"id": "000000000000000000000b", "name": "Audio", "category": "infrared_amplifier"}])
        remotes = {row["id"]: row for row in rows.values() if row["kind"] == "ir_remote"}
        self.assertEqual(set(remotes), {"0000000000000000000016", "000000000000000000000b"})   # canonical ids, once each
        self.assertEqual(remotes["0000000000000000000016"]["name"], "Air living room")
        self.assertNotIn("bf7b822ed9ae36d263o7vl", rows)

    def test_commands_follow_homectl_targets_and_report_reasons(self):
        self.inventory()
        self.rows()                                       # learns homectl's target map
        calls = []

        def run(command, **kwargs):
            calls.append(command[3:])
            return SimpleNamespace(returncode=self.rc, stdout="", stderr="error: x [key_rejected]")
        self.rc = 0
        with patch.object(self.b.subprocess, "run", side_effect=run):
            self.assertTrue(self.b.try_lan_command(BATH, "switch_2", True))
            self.assertTrue(self.b.try_lan_command(KITCHEN_CURTAIN, "switch_2", True))
            self.assertTrue(self.b.try_lan_command(KITCHEN_CURTAIN, "switch_1", False))
            self.assertTrue(self.b.try_lan_command(CURTAIN2, "percent_control", 30))
            self.rc = 3
            self.assertIsNone(self.b.try_lan_command(MAIN, "switch_1", False))
            self.assertEqual(self.b._last_lan_error.reason, "key_rejected")
            self.assertIsNone(self.b.try_lan_command(CURTAIN2, "percent_control", True))   # bool is not a percent
        self.assertEqual(calls, [["on", "bathroom"], ["curtain", "open"], ["curtain", "stop"],
                                 ["curtain2", "pct", "30"], ["off", "kitchen"]])

    def test_shadow_is_a_fresh_read_with_a_reason(self):
        self.inventory()
        self.assertEqual(self.b.shadow(MAIN), {"switch_1": True, "switch_2": False})
        self.assertEqual(self.reads[-1], False)                        # verify reads skip sleepy sensors
        self.read = homectl_read(gateway="key_rejected")
        body = self.b.shadow(MAIN)
        self.assertEqual(body["reason"], "key_rejected")
        self.assertIn("re-key", body["error"])
        self.read = None
        self.assertEqual(self.b.shadow(MAIN)["reason"], "hub_unreachable")

    def test_router_feed_says_why_it_is_stale(self):
        with open(self.paths["ROUTER_FEED_FILE"], "w") as handle:
            json.dump({"observed_at": time.time() - 4 * 86400, "collector": {"supported": False}}, handle)
        blob = self.b.router_blob()
        self.assertEqual((blob["ok"], blob["stale"], blob["reason"]), (False, True, "router_unsupported"))

    def test_ac_remembered_state_is_marked_stale(self):
        remembered = {"power": "on", "mode": "heat", "temp": 27, "fan": "high", "updated": "2026-11-09T19:52:01", "timers": []}
        with patch.object(self.b, "acctl", return_value=(True, json.dumps(remembered))):
            state, _ = self.b.ac_state()
        self.assertTrue(state["stale"])
        import datetime
        utc = datetime.datetime(2026, 11, 9, 17, 52, 1, tzinfo=datetime.timezone.utc)   # 19:52:01 Israel (UTC+2)
        self.assertEqual(state["updatedAt"], int(utc.timestamp() * 1000))
        self.assertIn("Nov 9", state["staleReason"])
        self.assertFalse(state["readback"])

    def test_snapshot_endpoint_carries_the_house_summary(self):
        self.inventory()
        self.feed()            # without a live feed the door sensor is honestly "feed_down"
        self.b._snapshot_cache = None
        self.b.refresh_snapshot()
        devices, observed_at, _ = self.b.snapshot()
        self.assertTrue(devices and all("kind" in d for d in devices))
        self.assertEqual(self.b._lan_summary["state"], "ok")


if __name__ == "__main__":
    unittest.main()
