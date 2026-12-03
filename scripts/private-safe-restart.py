"""Run on VPS: restart private runtime only when actual API run count is zero."""
import pathlib,shlex,json,subprocess
env={}
for line in pathlib.Path('/etc/tiller-gf/private.env').read_text().splitlines():
    if '=' in line and not line.startswith('#'):
        key,value=line.split('=',1);env[key]=shlex.split(value)[0] if value else ''
pid=subprocess.check_output(['systemctl','show','-p','MainPID','--value','tiller-gf.service'],text=True).strip()
worker="import json,sys,urllib.request;p=json.load(sys.stdin);r=urllib.request.Request('http://127.0.0.1:8662/health/detailed',headers={'Authorization':'Bearer '+p['key']});b=json.load(urllib.request.urlopen(r,timeout=10));print(json.dumps({'busy':b['gateway_busy'],'runs':b['readiness']['checks']['background_queues']['active_api_runs']}))"
result=subprocess.run(['nsenter','-t',pid,'-n','python3','-c',worker],input=json.dumps({'key':env['TILLER_HERMES_KEY']}),text=True,capture_output=True,check=True)
state=json.loads(result.stdout);print(json.dumps(state),flush=True)
assert not state['busy'] and state['runs']==0,'Active runs: preserving private service'
subprocess.run(['systemctl','restart','tiller-gf.service'],check=True)
print('Private service restarted; shared proxy untouched.')
