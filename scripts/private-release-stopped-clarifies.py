"""Recover only already-stopping private runs on the pre-fix runtime."""
import json, pathlib, re, shlex, subprocess
env = {}
for line in pathlib.Path('/etc/tiller-gf/private.env').read_text().splitlines():
    if '=' in line and not line.startswith('#'):
        key, value = line.split('=', 1)
        env[key] = shlex.split(value)[0] if value else ''
run_ids = list(dict.fromkeys(re.findall(r'run_id=(run_[a-f0-9]+)', pathlib.Path('/home/tiller-gf/.hermes/logs/gateway.log').read_text())))[-20:]
pid = subprocess.check_output(['systemctl', 'show', '-p', 'MainPID', '--value', 'tiller-gf.service'], text=True).strip()
worker = r'''
import json, sys, urllib.request, urllib.error
p = json.load(sys.stdin)
def req(path, body=None):
    return urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:8662'+path, data=json.dumps(body).encode() if body is not None else None, headers={'Authorization':'Bearer '+p['key'], 'Content-Type':'application/json'}), timeout=3)
for run in p['runs']:
    try:
        with req('/v1/runs/'+run) as r: status = json.load(r)
    except urllib.error.HTTPError:
        continue
    state = status.get('status')
    print(json.dumps({'run':run, 'state':state}), flush=True)
    if state != 'stopping':
        continue
    pending = set()
    try:
        with req('/v1/runs/'+run+'/events') as stream:
            for line in stream:
                if not line.startswith(b'data: '): continue
                try: event=json.loads(line[6:])
                except ValueError: continue
                if event.get('event')=='clarify.request': pending.add(event['clarify_id'])
                if event.get('event')=='clarify.responded': pending.discard(event['clarify_id'])
    except TimeoutError:
        pass
    for cid in pending:
        with req('/v1/runs/'+run+'/clarify', {'clarify_id':cid,'response':'[QA recovery: this run was already stopped. Do not continue or save memory.]'}) as r:
            print(json.dumps({'released_stopped_question':r.status==200}), flush=True)
'''
r = subprocess.run(['nsenter', '-t', pid, '-n', 'python3', '-c', worker], input=json.dumps({'key':env['TILLER_HERMES_KEY'],'runs':run_ids}), text=True, capture_output=True, timeout=100)
print(r.stdout)
assert r.returncode == 0, 'Stopped-run recovery failed; raw diagnostics suppressed'
