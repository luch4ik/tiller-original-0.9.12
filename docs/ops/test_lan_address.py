import json
import os
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

import lan_address


class ResolverTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = os.path.join(self.tmp.name, "state", "lan-addresses.json")
        patcher = patch.object(lan_address, "CACHE_FILE", self.cache)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)
        self.device = {"id": "gw", "ip": "10.0.0.2", "version": 3.4}
        self.scans = []

    def scanner(self, found):
        def devices(**kwargs):
            self.scans.append(kwargs)
            return found
        return types.SimpleNamespace(scanner=types.SimpleNamespace(devices=devices))

    def resolve(self, found=None, reachable=(), **kwargs):
        reach = set(reachable)
        with patch.dict(sys.modules, tinytuya=self.scanner(found or {})):
            with patch.object(lan_address, "_reachable", side_effect=lambda ip, timeout=0.4: ip in reach):
                return lan_address.resolve(self.device, **kwargs)

    def test_config_address_answers_without_scanning(self):
        where = self.resolve(reachable={"10.0.0.2"})
        self.assertEqual((where["ip"], where["source"], where["found"]), ("10.0.0.2", "config", True))
        self.assertEqual(self.scans, [])

    def test_moved_device_is_found_by_id_with_its_broadcast_version_and_persisted(self):
        found = {"gw": {"ip": "192.0.2.4", "version": "3.5", "productKey": "keyx"}}
        where = self.resolve(found, reachable={"192.0.2.4"})
        self.assertEqual((where["ip"], where["version"], where["source"]), ("192.0.2.4", 3.5, "scan"))
        self.assertEqual(self.scans[0]["wantids"], ["gw"])
        self.assertFalse(self.scans[0]["poll"])           # passive only: no device connections
        self.assertFalse(self.scans[0]["forcescan"])      # no subnet sweep
        saved = json.load(open(self.cache))["devices"]["gw"]
        self.assertEqual((saved["ip"], saved["version"]), ("192.0.2.4", 3.5))
        self.assertEqual(set(saved), {"ip", "version", "product_key", "seen_at", "source"})  # never a local key
        # the next caller (another process) uses the cache, version included, no scan
        again = self.resolve(reachable={"192.0.2.4"})
        self.assertEqual((again["ip"], again["version"], again["source"]), ("192.0.2.4", 3.5, "cache"))
        self.assertEqual(len(self.scans), 1)

    def test_other_devices_cannot_redirect(self):
        where = self.resolve({"other": {"ip": "192.168.1.9", "version": "3.4"}}, reachable={"192.168.1.9"})
        self.assertEqual((where["ip"], where["found"]), ("10.0.0.2", False))

    def test_invalid_or_public_addresses_are_ignored(self):
        for value in [None, "invalid", "8.8.8.8", "127.0.0.1", "169.254.1.1"]:
            lan_address._write(lan_address._empty())
            where = self.resolve({"gw": {"ip": value, "version": "3.5"}}, reachable={value})
            self.assertFalse(where["found"], value)
            self.assertEqual(where["ip"], "10.0.0.2")

    def test_a_miss_is_remembered_so_an_absent_device_costs_one_scan(self):
        self.resolve({}, reachable=())
        self.resolve({}, reachable=())
        self.assertEqual(len(self.scans), 1)
        with patch.object(lan_address, "_now", return_value=lan_address._now() + lan_address.MISS_BACKOFF + 1):
            self.resolve({}, reachable=())
        self.assertEqual(len(self.scans), 2)

    def test_force_rescans_even_when_the_cached_address_answers(self):
        self.resolve({"gw": {"ip": "192.0.2.4", "version": "3.5"}}, reachable={"192.0.2.4"})
        where = self.resolve({"gw": {"ip": "192.168.1.77", "version": "3.5"}},
                             reachable={"192.0.2.4", "192.168.1.77"}, force=True)
        self.assertEqual((where["ip"], where["source"]), ("192.168.1.77", "scan"))

    def test_confirm_trusts_a_recent_scan_and_rescans_an_old_one(self):
        self.resolve({"gw": {"ip": "192.0.2.4", "version": "3.5"}}, reachable={"192.0.2.4"})
        with patch.dict(sys.modules, tinytuya=self.scanner({})):
            recent = lan_address.confirm(self.device)
        self.assertEqual((recent["ip"], recent["version"], recent["source"]), ("192.0.2.4", 3.5, "cache"))
        self.assertEqual(len(self.scans), 1)
        later = lan_address._now() + lan_address.CONFIRM_FRESH + 1
        with patch.object(lan_address, "_now", return_value=later):
            with patch.dict(sys.modules, tinytuya=self.scanner({"gw": {"ip": "192.168.1.50", "version": "3.5"}})):
                with patch.object(lan_address, "_reachable", return_value=True):
                    moved = lan_address.confirm(self.device)
        self.assertEqual((moved["ip"], moved["source"]), ("192.168.1.50", "scan"))

    def test_scanner_failure_never_raises(self):
        broken = types.SimpleNamespace(scanner=types.SimpleNamespace(devices=lambda **k: 1 / 0))
        with patch.dict(sys.modules, tinytuya=broken):
            with patch.object(lan_address, "_reachable", return_value=False):
                where = lan_address.resolve(self.device)
        self.assertEqual((where["ip"], where["found"]), ("10.0.0.2", False))

    def test_resolve_address_compatibility(self):
        with patch.dict(sys.modules, tinytuya=self.scanner({})):
            with patch.object(lan_address, "_reachable", return_value=True):
                self.assertEqual(lan_address.resolve_address({"id": "gw", "ip": "10.0.0.2"}), "10.0.0.2")


if __name__ == "__main__":
    unittest.main()
