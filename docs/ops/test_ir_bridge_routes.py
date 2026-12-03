import importlib.machinery
import importlib.util
import json
from pathlib import Path
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.request

from home_ir import IrBridge, REMOTES
from home_tv import TvBridge, unavailable


def load_bridge():
    loader = importlib.machinery.SourceFileLoader("test_relay_tuya_bridge", str(Path(__file__).with_name("relay-tuya-bridge.py")))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    with patch("sys.argv", ["relay-tuya-bridge.py"]):
        loader.exec_module(module)
    return module


class BridgeRoutesTest(unittest.TestCase):
    def test_ir_and_existing_ac_routes_coexist_without_device_access(self):
        bridge = load_bridge()
        ir_calls, ac_calls = [], []
        remembered = {"power": "off", "mode": "cool", "temp": 22, "fan": "high", "updated": "test", "timers": []}

        def ir_runner(command, **kwargs):
            if command[-1] == "status":
                body = {"configured": True, "backend": "zigbee", "keys": {"audio": ["mute", "vol+", "vol-"]}}
            else:
                ir_calls.append(command[-3:])
                body = {"ok": True, "remote": "audio", "key": "vol+"}
            return SimpleNamespace(returncode=0, stdout=json.dumps(body))

        def ac_runner(args, **kwargs):
            ac_calls.append(args)
            return True, json.dumps(remembered) if args == ["status", "--json"] else "stored"

        bridge._ir_bridge = IrBridge(ir_runner)
        tv_runner = lambda command, **kwargs: SimpleNamespace(returncode=0, stdout=json.dumps(unavailable("Test TV offline") if command[-1] == "status" else {"ok": True, "command": "mute", "status": "command-accepted"}))
        bridge._tv_bridge = TvBridge(tv_runner)
        bridge.acctl = ac_runner
        server = bridge.ThreadingHTTPServer(("127.0.0.1", 0), bridge.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = "http://127.0.0.1:%s" % server.server_port

        def request(path, body=None):
            data = None if body is None else json.dumps(body).encode()
            req = urllib.request.Request(base + path, data=data, headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=2) as response:
                return json.load(response)

        try:
            tv = request("/tv")
            self.assertEqual(tv["id"], "samsung-tv")
            self.assertFalse(tv["available"])
            tv_command = {"command": "mute", "value": False, "request_id": "tv-route-request-00001"}
            self.assertEqual(request("/tv", tv_command)["request_id"], tv_command["request_id"])
            inventory = request("/ir")
            self.assertTrue(inventory["remotes"][0]["available"])
            self.assertFalse(inventory["remotes"][1]["available"])
            self.assertEqual(inventory["remotes"][2]["control"], "climate")
            self.assertEqual(bridge.ir_keys(), {"audio": ["mute", "vol+", "vol-"]})
            ac = request("/ac")
            self.assertFalse(ac["readback"])
            self.assertEqual(ac["temp"], 22)
            self.assertEqual(ac_calls, [["status", "--json"]])
            self.assertEqual(ir_calls, [])
            command = {"device_id": REMOTES[0][0], "key": "vol+", "request_id": "ir-route-request-00001"}
            self.assertEqual(request("/ir", command), request("/ir", command))
            self.assertEqual(ir_calls, [["send", "audio", "vol+"]])
            self.assertTrue(request("/ac", {"action": "set", "temp": 24, "mode": "cool", "fan": "low"})["ok"])
            self.assertEqual(ac_calls[-2:], [["set", "24", "cool", "low"], ["status", "--json"]])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
