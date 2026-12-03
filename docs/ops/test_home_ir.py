import json
import subprocess
import unittest
from types import SimpleNamespace

from home_ir import IrBridge, IrError, REMOTES, local_send, local_status


class FakeBlaster:
    def __init__(self, configured=True):
        self.ready = configured
        self.sent = []
        self.store = {"audio": {"volup": {"timings": [9000, 4500, 560, 560]}}}

    def configured(self):
        return self.ready

    def load_store(self):
        return self.store

    def backend(self):
        return self

    def send(self, timings, frequency):
        self.sent.append((timings, frequency))


class HomeIrTest(unittest.TestCase):
    def test_status_never_sends_and_only_exposes_valid_learned_keys(self):
        blaster = FakeBlaster()
        blaster.store["audio"].update({"mute": {"timings": []}, "vol;reboot": {"timings": [1, 2]}})
        self.assertEqual(local_status(blaster), {"configured": True, "backend": "local", "readback": False,
                                                "keys": {"audio": ["volup"], "tv": [], "ac": []}})
        self.assertEqual(blaster.sent, [])

    def test_unconfigured_blaster_never_falls_back_to_cloud(self):
        for blaster in (None, FakeBlaster(False)):
            self.assertEqual(local_status(blaster), {"configured": False, "backend": None, "readback": False, "keys": {}})
            with self.assertRaises(IrError):
                local_send(blaster, "audio", "volup")

    def test_one_volume_press_emits_exactly_once(self):
        blaster = FakeBlaster()
        self.assertTrue(local_send(blaster, "audio", "volup")["ok"])
        self.assertEqual(len(blaster.sent), 1)
        for remote, key in (("audio", "voldown"), ("audio", "volup x20"), ("gate", "open")):
            with self.assertRaises(IrError):
                local_send(blaster, remote, key)
        self.assertEqual(len(blaster.sent), 1)

    def test_ac_uses_exact_learned_preset_not_an_inferred_thermostat(self):
        blaster = FakeBlaster()
        blaster.store["ac"] = {"cool_24_auto": {"timings": [3000, 4000], "freq": 38000}}
        local_send(blaster, "ac", "cool_24_auto")
        self.assertEqual(blaster.sent, [([3000, 4000], 38000)])

    def test_bridge_always_lists_setup_requirements_without_claiming_room_state(self):
        calls = []

        def runner(command, **kwargs):
            calls.append(command)
            return SimpleNamespace(returncode=0, stdout=json.dumps({"configured": False, "keys": {}}))

        bridge = IrBridge(runner)
        snapshot = bridge.snapshot()
        self.assertEqual(len(snapshot["remotes"]), 3)
        self.assertFalse(snapshot["physicalVerified"])
        self.assertTrue(all(not remote["available"] and remote["reason"] for remote in snapshot["remotes"]))
        bridge.snapshot()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][-1], "status")

    def test_duplicate_request_is_not_retransmitted_and_id_collision_is_rejected(self):
        calls = []

        def runner(command, **kwargs):
            calls.append(command)
            return SimpleNamespace(returncode=0, stdout=json.dumps({"ok": True, "remote": "audio", "key": "volup"}))

        bridge = IrBridge(runner)
        request = {"device_id": REMOTES[0][0], "key": "volup", "request_id": "ir-request-000000001"}
        self.assertEqual(bridge.send(request), bridge.send(request))
        self.assertEqual(len(calls), 1)
        with self.assertRaises(IrError):
            bridge.send({**request, "key": "mute"})
        with self.assertRaises(IrError):
            bridge.send({**request, "count": 20})
        self.assertEqual(len(calls), 1)

    def test_timeout_is_retained_instead_of_retrying_physical_actuation(self):
        calls = []

        def runner(command, **kwargs):
            calls.append(command)
            raise subprocess.TimeoutExpired(command, 15)

        bridge = IrBridge(runner)
        request = {"device_id": REMOTES[0][0], "key": "volup", "request_id": "ir-request-000000001"}
        for _ in range(2):
            with self.assertRaises(IrError):
                bridge.send(request)
        self.assertEqual(len(calls), 1)

    def test_unconfirmed_delivery_does_not_pass(self):
        bridge = IrBridge(lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout='{"ok":true}'))
        with self.assertRaises(IrError):
            bridge.send({"device_id": REMOTES[0][0], "key": "volup", "request_id": "ir-request-000000001"})

    def test_existing_zigbee_codes_are_available_without_esp32_configuration(self):
        zigbee = fake_zigbee()
        inventory = local_status(FakeBlaster(False), zigbee)
        self.assertTrue(inventory["configured"])
        self.assertEqual(inventory["backend"], "zigbee")
        self.assertEqual(inventory["keys"], {"audio": ["mute", "vol+", "vol-"], "tv": [], "ac": []})
        self.assertEqual(zigbee.sent, [])

    def test_zigbee_sender_accepts_exact_stored_plus_key_once_and_rejects_unknown_keys(self):
        zigbee = fake_zigbee()
        self.assertTrue(local_send(None, "audio", "vol+", zigbee)["ok"])
        self.assertEqual(zigbee.sent, [([9000, 4500, 560, 560], 1)])
        for remote, key in [("tv", "power"), ("audio", "vol+;reboot"), ("audio", "vol+ x20"), ("ac", "<state>")]:
            with self.assertRaises(IrError):
                local_send(None, remote, key, zigbee)
        self.assertEqual(len(zigbee.sent), 1)

    def test_configured_esp32_remains_authoritative_and_zigbee_failure_is_not_success(self):
        zigbee = fake_zigbee()
        blaster = FakeBlaster()
        local_send(blaster, "audio", "volup", zigbee)
        self.assertEqual(len(blaster.sent), 1)
        self.assertEqual(zigbee.sent, [])
        with self.assertRaises(IrError):
            local_send(blaster, "audio", "vol+", zigbee)
        zigbee.send_pulses = lambda *args, **kwargs: 1
        with self.assertRaises(IrError):
            local_send(None, "audio", "mute", zigbee)

    def test_malformed_stored_codes_are_not_capabilities(self):
        zigbee = fake_zigbee()
        zigbee.load = lambda: {"audio": {"broken": "invalid", "space key": [1, 2], "bad_pulses": [-1, 2]}, "tv": None}
        zigbee.load_refs = lambda: {"vol+": "invalid"}
        self.assertEqual(local_status(None, zigbee)["keys"], {"audio": [], "tv": [], "ac": []})
        self.assertEqual(zigbee.sent, [])

    def test_bridge_reports_truthful_tv_availability_and_separate_climate_controls(self):
        bridge = IrBridge(lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout=json.dumps(local_status(None, fake_zigbee()))))
        snapshot = bridge.snapshot()
        self.assertEqual(snapshot["backend"], "zigbee")
        self.assertFalse(snapshot["readback"])
        audio, tv, ac = snapshot["remotes"]
        self.assertEqual(audio["keys"], ["mute", "vol+", "vol-"])
        self.assertTrue(audio["available"])
        self.assertFalse(tv["available"])
        self.assertEqual(tv["keys"], [])
        self.assertEqual(ac["control"], "climate")
        self.assertFalse(ac["available"])

    def test_bridge_passes_plus_key_as_a_single_capability_checked_argument(self):
        calls = []
        def runner(command, **kwargs):
            calls.append(command)
            return SimpleNamespace(returncode=0, stdout=json.dumps({"ok": True, "remote": "audio", "key": "vol+"}))
        bridge = IrBridge(runner)
        self.assertTrue(bridge.send({"device_id": REMOTES[0][0], "key": "vol+", "request_id": "ir-request-000000002"})["ok"])
        self.assertEqual(calls[0][-3:], ["send", "audio", "vol+"])


def fake_zigbee():
    pulses = [9000, 4500, 560, 560]
    def decode(value):
        if not isinstance(value, list):
            raise ValueError("invalid stored code")
        return value
    sent = []
    def send(pulses, repeats):
        sent.append((pulses, repeats))
        return 0
    return SimpleNamespace(load=lambda: {"audio": {"mute": pulses}}, load_refs=lambda: {"vol+": pulses, "vol-": pulses},
                           stream_of=lambda value: value, ref_stream=lambda value: value,
                           tuyair=SimpleNamespace(decode=decode), send_pulses=send, sent=sent)


if __name__ == "__main__":
    unittest.main()
