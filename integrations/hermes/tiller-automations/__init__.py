"""Workspace-scoped automation tool. Configuration and credentials never enter tool output."""
from __future__ import annotations

import json
import os
import socket
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

CONDITION_HELP = (
    'A nested condition object. Combine with {"all":[conditions]} for AND or '
    '{"any":[conditions]} for OR. Leaves: '
    '{"type":"bluetooth","address":"AA:BB:CC:DD:EE:FF","state":"connected"} '
    '(or state disconnected); {"type":"location","latitude":32.0,"longitude":34.8,'
    '"radiusMeters":200,"state":"inside","label":"Home"} (or outside); '
    '{"type":"time","timezone":"Asia/Jerusalem","at":"08:30","days":[0,1,2,3,4]} '
    '(Sunday=0); time windows use after and before instead of at, and can cross midnight. '
    'A rule fires when the ENTIRE condition changes from false to true. Initial sensor '
    'snapshots do not fire. Use the exact Bluetooth address from devices. Ask the user '
    'to clarify ambiguous places, timezones, actions or AND/OR groupings.'
)
SCHEMA = {
    'name': 'tiller_automation',
    'description': (
        'Save, inspect, edit, pause, resume or delete phone automations. Use for requests '
        'like "when this phone connects to my car after 5pm, tell me my reminders". '
        'Actions are arbitrary instructions for Hermes, including home controls. '
        'Call devices first to find the phone and exact paired Bluetooth address. '
        'An explicit create request authorizes enabling the rule. Read back the saved '
        'conditions and action after success. For pause/resume update enabled false/true. '
        'Never invent missing information or replace these sensor rules with cron. '
        'No devices means the user must enable Automations in Tiller settings. '
        'Every run has a separate Hermes chat. Unconfirmed runs are never retried automatically.'
    ),
    'parameters': {
        'type': 'object',
        'properties': {
            'action': {'type': 'string', 'enum': ['list', 'devices', 'create', 'update', 'delete']},
            'id': {'type': 'string', 'description': 'Existing automation id, required for update/delete.'},
            'rule': {
                'type': 'object',
                'description': 'For create: name, deviceId, when and instruction required. For update: only changed fields plus revision from list.',
                'properties': {
                    'name': {'type': 'string'},
                    'deviceId': {'type': 'string', 'description': 'Exact registered phone id from devices.'},
                    'when': {'type': 'object', 'description': CONDITION_HELP, 'additionalProperties': True},
                    'instruction': {'type': 'string', 'description': 'The exact requested action for Hermes to carry out each time the condition becomes true.'},
                    'enabled': {'type': 'boolean', 'description': 'Defaults true on create. False pauses future actions.'},
                    'cooldownSeconds': {'type': 'number', 'description': 'Minimum time between runs, 10–86400; default 60.'},
                    'revision': {'type': 'integer', 'description': 'Current revision from list, for safe updates.'},
                },
                'additionalProperties': False,
            },
        },
        'required': ['action'],
        'additionalProperties': False,
    },
}


def _config():
    # Hermes resolves request-scoped profile homes as well as process defaults.
    # Reading HERMES_HOME alone could borrow another profile's credential.
    try:
        from hermes_constants import get_hermes_home
        home = Path(get_hermes_home())
    except ImportError:
        home = Path(os.environ.get('HERMES_HOME', str(Path.home() / '.hermes')))
    config = json.loads((home / 'tiller-automations.json').read_text())
    if not isinstance(config, dict):
        raise ValueError('Invalid workspace automation configuration')
    base = config.get('url', 'http://localhost')
    if not isinstance(base, str):
        raise ValueError('Invalid configured Tiller origin')
    base = base.rstrip('/')
    parsed = urlparse(base)
    if parsed.scheme not in ('http', 'https') or not parsed.netloc or parsed.username is not None or parsed.password is not None or parsed.query or parsed.fragment:
        raise ValueError('Invalid configured Tiller origin')
    key = config['key']
    if not isinstance(key, str) or len(key) < 32:
        raise ValueError('Automation credential missing')
    unix_socket = config.get('socket')
    if unix_socket is not None and (not isinstance(unix_socket, str) or not unix_socket.startswith('/')):
        raise ValueError('Invalid configured Unix socket')
    return base, key, unix_socket


class _UnixConnection(HTTPConnection):
    def __init__(self, unix_socket):
        super().__init__('localhost', timeout=15)
        self.unix_socket = unix_socket

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.unix_socket)


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _handler(args: dict, **_kwargs) -> str:
    from tools.registry import tool_error, tool_result

    if args.get('action') not in ('list', 'devices', 'create', 'update', 'delete'):
        return tool_error('Choose list, devices, create, update or delete.')
    try:
        base, key, unix_socket = _config()
    except (OSError, ValueError, KeyError, TypeError):
        return tool_error('Phone automations are not configured for this Hermes workspace. Do not claim an automation was created.')
    body = json.dumps(args).encode()
    if len(body) > 50000:
        return tool_error('Automation request is too large.')
    request = Request(base + '/api/automations/tool', data=body, method='POST',
                      headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})
    try:
        if unix_socket:
            connection = _UnixConnection(unix_socket)
            try:
                connection.request('POST', '/api/automations/tool', body=body, headers=dict(request.header_items()))
                response = connection.getresponse()
                result = json.loads(response.read(4 * 1024 * 1024))
                if not isinstance(result, dict):
                    raise ValueError('Invalid Tiller automation response')
                if response.status != 200:
                    return tool_error(f'Tiller automation request failed (HTTP {response.status}). ' + str(result.get('error', ''))[:500])
            finally:
                connection.close()
        else:
            with build_opener(_NoRedirect()).open(request, timeout=15) as response:
                result = json.loads(response.read(4 * 1024 * 1024))
        if not isinstance(result, dict):
            raise ValueError('Invalid Tiller automation response')
        if isinstance(result.get('runs'), list):
            result['runs'] = [{k: v for k, v in run.items() if k != 'instruction'} for run in result['runs'][:10] if isinstance(run, dict)]
        return tool_result(result)
    except HTTPError as error:
        try:
            detail = json.loads(error.read(2000)).get('error', '')
        except (ValueError, AttributeError):
            detail = ''
        finally:
            error.close()
        return tool_error(f'Tiller automation request failed (HTTP {error.code}). ' + str(detail)[:500])
    except (OSError, ValueError, HTTPException):
        return tool_error('Tiller did not confirm the automation operation. Check list before retrying a change; do not claim success.')


def register(ctx):
    ctx.register_tool(name='tiller_automation', toolset='tiller_automations', schema=SCHEMA,
                      handler=_handler, description='Manage phone Bluetooth, location and time automations', emoji='⏱')
