"""VPS read-only QA: explicit home grants and denied owner access."""
import importlib.util
import json
from pathlib import Path

root = Path('/opt/tiller-releases/current')
spec = importlib.util.spec_from_file_location('activation', root / 'scripts/activate-shared.py')
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)
w = next(w for w in json.loads((root / 'docs/ops/workspaces.json').read_text())['workspaces'] if w['id'] == 'gf')
expected = set(json.loads(Path(w['brokerConfig']).read_text())['allowedDeviceIds'])
status, body = a.request(w, '/api/tuya/devices')
assert status == 200, 'Device inventory unavailable'
actual = {d['id'] for d in body['devices']}
assert actual == expected, 'Unexpected device grants'
status, gates = a.request(w, '/api/home/gates')
assert status == 200 and {gate['id'] for gate in gates['gates']} == set(json.loads(Path(w['brokerConfig']).read_text())['allowedGateIds'])
assert a.request(w, '/api/tuya/events?since=0')[0] == 200
status, sessions = a.request(w, '/api/claude/sessions')
assert status == 200 and sessions['sessions'] == [] and sessions['headedAgents'] == []
assert sessions['desktop']['available'] is False
for route in ['/api/fs/list', '/api/studio/state']:
    assert a.request(w, route)[0] == 403, 'Owner endpoint exposed'
status, result = a.request(w, '/api/rpc', {'method': 'thread/resume', 'params': {'threadId': 'terminal-synthetic-access-check'}})
assert status == 502 and result.get('error') == 'Operation unavailable in this private chat instance.', 'Owner terminal RPC not denied'
print(json.dumps({'gf_lights': [d['name'] for d in body['devices']], 'laptop_sessions_hidden': True, 'owner_endpoints_denied': True, 'physical_commands_sent': 0}))
