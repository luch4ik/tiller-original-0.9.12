"""Run on VPS: activate staged receipts only while gateways and jobs are idle."""
import importlib.util
import json
from pathlib import Path
import subprocess
import urllib.request

spec = importlib.util.spec_from_file_location('activation', '/opt/tiller-releases/current/scripts/activate-shared.py')
a = importlib.util.module_from_spec(spec); spec.loader.exec_module(a)
workspaces = json.loads(Path('/opt/tiller-releases/current/docs/ops/workspaces.json').read_text())['workspaces']
for workspace in workspaces:
    a.idle(workspace)
    if workspace.get('socket'):
        for file in (Path('/var/lib') / ('tiller-'+workspace['id']+'-code-state/jobs')).glob('proc_*.json'):
            assert json.loads(file.read_text()).get('status') != 'running', 'Private code job active; activation deferred'
    if not workspace.get('socket'):
        env = a.environment(workspace['env'])
        request = urllib.request.Request(env['TILLER_HERMES_URL'] + '/health/detailed', headers={'Authorization': 'Bearer ' + env['TILLER_HERMES_KEY']})
        state = json.load(urllib.request.urlopen(request, timeout=15))
        queues = state['readiness']['checks']['background_queues']
        assert not state['gateway_busy'] and queues['active_api_runs'] == 0 and queues.get('active_delegations', 0) == 0, 'Owner gateway busy; activation deferred'
    home = Path(workspace.get('home', '/root')) / '.hermes'
    checkpoint = home / 'processes.json'
    if checkpoint.exists():
        assert not json.loads(checkpoint.read_text()), 'Background processes present; activation deferred'
    else:
        # A fresh private registry has no checkpoint until its first process.
        assert workspace.get('socket'), 'Owner process checkpoint unavailable'
        pid = a.run('systemctl', 'show', '-p', 'MainPID', '--value', workspace['service'])
        children = (Path('/proc') / pid / 'task' / pid / 'children').read_text().split()
        gateways = [p for p in children if b'private-tools.py' in (Path('/proc') / p / 'cmdline').read_bytes()]
        assert len(gateways) == 1, 'Private gateway process not identified'
        p = gateways[0]
        assert not (Path('/proc') / p / 'task' / p / 'children').read_text().strip(), 'Private child jobs present'
    print(workspace['id'] + ': no active API runs or checkpointed processes', flush=True)

subprocess.run(['systemctl', '--user', 'restart', 'hermes-gateway.service'], check=True)
for workspace in workspaces:
    if workspace.get('socket'):
        subprocess.run(['systemctl', 'restart', workspace['service']], check=True)
print('Activated durable delivery; model proxy untouched.')
