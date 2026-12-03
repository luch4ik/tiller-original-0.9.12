"""Narrow VPS allowlist rollout; no shared proxy restart or credential changes.

Uses the current release's idle/health gates and remote apply_patch helper.
"""
import json
from pathlib import Path
import shlex
import subprocess

root = Path(__file__).resolve().parents[1]
remote = r'''
import importlib.util,json,sys,subprocess
from pathlib import Path
spec=importlib.util.spec_from_file_location('activation','/opt/tiller-releases/current/scripts/activate-shared.py')
a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)
registry=Path('/etc/tiller/workspaces.json')
if not registry.exists():registry=Path('/opt/tiller-releases/current/docs/ops/workspaces.json')
workspaces=json.loads(registry.read_text())['workspaces']
for w in workspaces:a.idle(w)
payload=json.load(sys.stdin)
path=Path('/opt/tiller-realtime/realtime-proxy.py')
old=path.read_text()
assert "MODELS = ('gpt-realtime-2.1', 'gpt-realtime')" in old or 'gpt-realtime-mini' in old
changes={str(path):old.replace("MODELS = ('gpt-realtime-2.1', 'gpt-realtime')", "MODELS = ('gpt-realtime', 'gpt-realtime-mini', 'gpt-realtime-2.1')")}
for w in workspaces:
 p=Path(w['env']);lines=p.read_text().splitlines()
 assert any(line.startswith('TILLER_REALTIME_MODELS=') for line in lines), 'Workspace voice not configured'
 changes[str(p)]='\n'.join('TILLER_REALTIME_MODELS=gpt-realtime,gpt-realtime-mini,gpt-realtime-2.1' if line.startswith('TILLER_REALTIME_MODELS=') else line for line in lines)+'\n'
original={p:Path(p).read_text() for p in changes}
services=['tiller-realtime']+[w['service'] for w in workspaces]
try:
 for p,value in changes.items():a.patch(p,value)
 subprocess.run(['python3','-m','py_compile',str(path)],check=True,capture_output=True)
 subprocess.run(['systemctl','restart',*services],check=True,capture_output=True,timeout=40)
 import time;time.sleep(2)
 a.health(workspaces)
 for w in workspaces:
  code,body=a.request(w,'/api/realtime/models');assert code==200 and 'gpt-realtime-mini' in body['models']
 print('Mini enabled for registered VPS workspaces; shared ai-proxy untouched.')
except Exception:
 for p,value in original.items():a.patch(p,value)
 subprocess.run(['systemctl','restart',*services],capture_output=True,timeout=40)
 raise RuntimeError('Mini rollout failed; prior files restored; inspect service health') from None
'''
result = subprocess.run(['ssh','-o','ConnectTimeout=8','omc-luchik','python3 -c '+shlex.quote(remote)],
    input=json.dumps({}),text=True,capture_output=True,timeout=100)
if result.returncode:
    # Exception text from credential/idle helpers may contain request details.
    raise SystemExit('Mini rollout did not complete. Remote diagnostic output suppressed; inspect idle/health gates.')
print(result.stdout.strip())
