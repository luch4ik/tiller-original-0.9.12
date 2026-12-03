"""Local fixtures only: no production services, credentials, or home actions."""
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import socketserver
import sys
import tempfile
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[3]
SOURCE = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


plugin = load('automation_plugin', SOURCE / '__init__.py')
installer = load('automation_installer', ROOT / 'scripts/install-automation-plugin.py')


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        self.server.requests.append((self.path, self.headers.get('Authorization'), json.loads(self.rfile.read(int(self.headers['Content-Length'])))))
        self.send_response(self.server.status)
        if self.server.status == 302:
            self.send_header('Location', self.server.redirect)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps(self.server.result).encode())


class UnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


@contextlib.contextmanager
def server(unix=None):
    instance = UnixServer(str(unix), Handler) if unix else ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    instance.requests = []
    instance.status = 200
    instance.result = {'devices': [{'id': 'fixture-phone'}]}
    instance.redirect = 'http://127.0.0.1:1/must-not-follow'
    thread = threading.Thread(target=instance.serve_forever, daemon=True)
    thread.start()
    try:
        yield instance
    finally:
        instance.shutdown()
        instance.server_close()
        thread.join()


class PluginTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='tiller-plugin-test-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / 'home'
        self.state = Path(self.temp.name) / 'state'
        self.home.mkdir()
        self.state.mkdir()
        (self.home / 'config.yaml').write_text('toolsets: [memory]\nplatform_toolsets:\n  api_server: [memory]\nplugins:\n  enabled: [fixture-existing]\n')
        registry = types.ModuleType('tools.registry')
        registry.tool_result = lambda value: {'success': True, 'data': value}
        registry.tool_error = lambda value: {'success': False, 'error': value}
        constants = types.ModuleType('hermes_constants')
        constants.get_hermes_home = lambda: self.home
        modules = patch.dict(sys.modules, {'tools': types.ModuleType('tools'), 'tools.registry': registry, 'hermes_constants': constants})
        modules.start()
        self.addCleanup(modules.stop)

    def install(self, url=None, unix=None):
        with contextlib.redirect_stdout(None):
            installer.install(SOURCE, self.home, self.state, url, str(unix) if unix else None)
        return json.loads((self.home / 'tiller-automations.json').read_text())

    def test_repeat_install_preserves_key_config_and_private_modes(self):
        first = self.install('http://127.0.0.1:8655')
        second = self.install('http://127.0.0.1:8655')
        self.assertEqual(first, second)
        self.assertEqual(len(list(self.home.glob('automation-install-backup-*'))), 2)
        config = yaml.safe_load((self.home / 'config.yaml').read_text())
        self.assertEqual(config['platform_toolsets']['api_server'], ['memory', 'tiller_automations'])
        self.assertEqual(config['plugins']['enabled'], ['fixture-existing', 'tiller-automations'])
        for file in [self.state / 'automation-tool.key', self.home / 'tiller-automations.json', self.home / 'config.yaml', self.home / 'plugins/tiller-automations/__init__.py']:
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)

    def test_owner_http_and_scoped_auth(self):
        with server() as api:
            config = self.install('http://127.0.0.1:' + str(api.server_address[1]))
            result = plugin._handler({'action': 'devices'})
            self.assertTrue(result['success'])
            self.assertEqual(api.requests, [('/api/automations/tool', 'Bearer ' + config['key'], {'action': 'devices'})])
            api.status, api.result = 401, {'error': 'Automation tool authentication required.'}
            result = plugin._handler({'action': 'devices'})
            self.assertFalse(result['success'])
            self.assertIn('HTTP 401', result['error'])
            self.assertNotIn(config['key'], str(result))

    def test_private_unix_transport_and_rejected_request(self):
        socket = Path(self.temp.name) / 'private.sock'
        with server(socket) as api:
            config = self.install(unix=socket)
            self.assertNotIn('url', config)
            self.assertTrue(plugin._handler({'action': 'list'})['success'])
            self.assertEqual(api.requests[0][1], 'Bearer ' + config['key'])
            api.status, api.result = 409, {'error': 'Revision changed.'}
            self.assertIn('HTTP 409', plugin._handler({'action': 'update', 'id': 'fixture', 'rule': {'revision': 1}})['error'])

    def test_active_profile_home_wins_over_process_home(self):
        self.install('http://127.0.0.1:8655')
        other = Path(self.temp.name) / 'wrong-profile'
        other.mkdir()
        (other / 'tiller-automations.json').write_text(json.dumps({'key': 'wrong' * 10, 'url': 'http://127.0.0.1:1'}))
        with patch.dict(os.environ, {'HERMES_HOME': str(other)}):
            self.assertEqual(plugin._config()[0], 'http://127.0.0.1:8655')
        # Missing scoped config must fail closed, never borrow process credentials.
        (self.home / 'tiller-automations.json').unlink()
        with patch.dict(os.environ, {'HERMES_HOME': str(other)}):
            self.assertIn('not configured', plugin._handler({'action': 'list'})['error'])

    def test_malformed_config_and_response_never_claim_success(self):
        for config in [[], {'url': 1, 'key': 'x' * 64}, {'url': 'http://u:p@localhost', 'key': 'x' * 64}]:
            (self.home / 'tiller-automations.json').write_text(json.dumps(config))
            self.assertFalse(plugin._handler({'action': 'list'})['success'])
        with server() as api:
            self.install('http://127.0.0.1:' + str(api.server_address[1]))
            api.result = []
            self.assertFalse(plugin._handler({'action': 'list'})['success'])
            api.status = 302
            self.assertIn('HTTP 302', plugin._handler({'action': 'list'})['error'])
            self.assertEqual(len(api.requests), 2, 'redirect is not followed with the credential')


if __name__ == '__main__':
    unittest.main()
