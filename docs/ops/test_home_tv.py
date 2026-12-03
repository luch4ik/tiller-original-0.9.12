import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock
from home_tv import SamsungTv, TvBridge, TvError, SERVICE, read_json

ID = 'uuid:rest-identity-123456'
UDN = 'uuid:dmr-identity-123456'
CONFIG = {'rest_id': ID, 'udn': UDN, 'host': '10.0.0.5', 'ws_authorized': True}

class TvTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = Path(self.tmp.name) / 'cache.json'
        self.hosts = {'10.0.0.6': (ID, UDN)}
        self.writes = []
        self.search = Mock(return_value=['10.0.0.6'])
        self.clock = Mock(return_value=1000)
        self.tv = SamsungTv(CONFIG, self.cache, self.fetch, self.search, self.clock)
        self.tv.credentials = lambda: ('Noctalia', 'private-token')

    def tearDown(self):
        self.tmp.cleanup()

    def fetch(self, host, port, path, data=None, headers=None):
        if host not in self.hosts:
            raise OSError('unreachable')
        identity, udn = self.hosts[host]
        if path == '/api/v2/':
            return json.dumps({'device': {'id': identity, 'modelName': 'SAME-MODEL', 'PowerState': 'on'}}).encode()
        if path == '/dmr':
            return f'<root><device><UDN>{udn}</UDN><serviceList><service><serviceType>{SERVICE}</serviceType><controlURL>/upnp/control/RenderingControl1</controlURL><SCPDURL>/RenderingControl_1.xml</SCPDURL></service></serviceList></device></root>'.encode()
        if path == '/RenderingControl_1.xml':
            return b'<scpd><actionList><action><name>SetVolume</name></action><action><name>SetMute</name></action></actionList></scpd>'
        action = headers['SOAPAction'].split('#')[1].strip('"')
        if action.startswith('Set'):
            self.writes.append((host, action, data))
        body = '<CurrentVolume>12</CurrentVolume>' if action == 'GetVolume' else '<CurrentMute>0</CurrentMute>' if action == 'GetMute' else ''
        return f'<Envelope><Body><u:{action}Response xmlns:u="{SERVICE}">{body}</u:{action}Response></Body></Envelope>'.encode()

    def test_dhcp_change_recovers_and_status_never_writes(self):
        result = self.tv.status()
        self.assertTrue(result['available'])
        self.assertEqual(result['volume'], 12)
        self.assertFalse(result['muted'])
        self.assertEqual(self.writes, [])
        self.assertEqual(read_json(self.cache)['host'], '10.0.0.6')
        self.search.assert_called_once_with(UDN)
        self.tv.status()
        self.assertEqual(self.search.call_count, 1)

    def test_wrong_device_at_cached_ip_and_same_model_are_rejected(self):
        self.tv.status()
        self.hosts['10.0.0.6'] = ('uuid:different-same-model', UDN)
        self.hosts['10.0.0.7'] = (ID, UDN)
        self.search.return_value = ['10.0.0.6', '10.0.0.7']
        self.clock.return_value = 1011
        self.tv.send('volume', 13)
        self.assertEqual(self.writes[0][0], '10.0.0.7')

    def test_both_pinned_identities_required(self):
        self.hosts['10.0.0.6'] = (ID, 'uuid:different-dmr')
        self.assertFalse(self.tv.status()['available'])
        with self.assertRaises(TvError):
            self.tv.send('mute', True)
        self.assertEqual(self.writes, [])

    def test_missing_pin_never_discovers_or_commands(self):
        self.tv.config = {'host': '10.0.0.6'}
        self.assertFalse(self.tv.status()['available'])
        self.search.assert_not_called()
        with self.assertRaises(TvError): self.tv.send('volume', 5)

    def test_offline_does_not_mean_off_and_recovers_with_rate_limit(self):
        self.hosts.clear()
        first = self.tv.status()
        self.assertFalse(first['available'])
        self.assertEqual(first['power'], 'unknown')
        self.tv.status()
        self.assertEqual(self.search.call_count, 1)
        self.hosts['10.0.0.6'] = (ID, UDN)
        self.clock.return_value = 1011
        self.assertTrue(self.tv.status()['available'])

    def test_explicit_values_and_no_toggles(self):
        for command, value in [('volume', True), ('volume', 101), ('mute', 1), ('toggle', None), ('power_off', False)]:
            with self.assertRaises(TvError): self.tv.send(command, value)
        self.assertEqual(self.writes, [])

    def test_ws_has_one_connection_one_discrete_key_no_retry(self):
        ws = Mock()
        ws.recv.return_value = '{"event":"ms.channel.connect"}'
        factory = Mock(return_value=ws)
        self.tv.ws_factory = factory
        result = self.tv.send('power_off')
        self.assertFalse(result['physicalVerified'])
        factory.assert_called_once()
        self.assertEqual(json.loads(ws.send.call_args.args[0])['params']['DataOfCmd'], 'KEY_POWEROFF')
        ws.close.assert_called_once()

    def test_rejected_auth_is_remembered_without_repeated_pairing(self):
        ws = Mock(); ws.recv.return_value = '{"event":"ms.channel.unauthorized"}'
        factory = Mock(return_value=ws); self.tv.ws_factory = factory
        for _ in range(2):
            with self.assertRaises(TvError): self.tv.send('home')
        factory.assert_called_once()
        ws.send.assert_not_called()
        self.assertNotIn('home', [c['id'] for c in self.tv.status()['commands']])

    def test_bridge_dedupes_uncertain_delivery(self):
        runner = Mock(side_effect=OSError('timeout'))
        bridge = TvBridge(runner)
        body = {'command': 'volume', 'value': 10, 'request_id': 'tv-request-00000001'}
        for _ in range(2):
            with self.assertRaises(TvError): bridge.send(body)
        runner.assert_called_once()
        with self.assertRaises(TvError) as conflict: bridge.send({**body, 'value': 11})
        self.assertEqual(conflict.exception.status, 409)

    def test_bridge_ack_and_cache_invalidation(self):
        runner = Mock(return_value=SimpleNamespace(returncode=0, stdout=json.dumps({'ok': True, 'command': 'mute', 'status': 'command-accepted'})))
        bridge = TvBridge(runner); bridge.cache = (1000, {})
        body = {'command': 'mute', 'value': False, 'request_id': 'tv-request-00000001'}
        self.assertEqual(bridge.send(body)['request_id'], body['request_id'])
        self.assertIsNone(bridge.cache)
        self.assertEqual(bridge.send(body)['request_id'], body['request_id'])
        runner.assert_called_once()

if __name__ == '__main__': unittest.main()
