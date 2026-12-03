"""Run on VPS: exercise private tools using synthetic session data only."""
import json, pathlib, shlex, sqlite3, subprocess, time, uuid
env={}
for line in pathlib.Path('/etc/tiller-gf/private.env').read_text().splitlines():
    if '=' in line and not line.startswith('#'):
        k,v=line.split('=',1);env[k]=shlex.split(v)[0] if v else ''
pid=subprocess.check_output(['systemctl','show','-p','MainPID','--value','tiller-gf.service'],text=True).strip()
worker='''import json,sys,urllib.request
p=json.load(sys.stdin)
r=urllib.request.Request('http://127.0.0.1:8662'+p['path'],data=json.dumps(p['body']).encode() if p['body'] is not None else None,headers={'Authorization':'Bearer '+p['key'],'Content-Type':'application/json'})
with urllib.request.urlopen(r,timeout=20) as s:print(s.read().decode())
'''
def request(path,body=None):
    r=subprocess.run(['nsenter','-t',pid,'-n','python3','-c',worker],input=json.dumps({'key':env['TILLER_HERMES_KEY'],'path':path,'body':body}),text=True,capture_output=True,timeout=25)
    assert r.returncode==0,'Private API failed; details suppressed'
    return json.loads(r.stdout)
session='tiller-probe-tools-'+uuid.uuid4().hex
prompt='''Synthetic private capability QA. Do exactly these read-only checks:
1. Call skills_list; do not load or execute skills.
2. Call session_search with query TILLER_QA_NONEXISTENT_''' + uuid.uuid4().hex + ''' (do not list or read other sessions).
3. Call todo with no arguments to read this new session's empty task list.
Do not save memory, change files or access owner data. Reply QA_DONE after these three tools succeed; report a tool error if any fails.'''
run=request('/v1/runs',{'session_id':session,'input':prompt,'model':'bedrock/us.openai.gpt-6-astra','provider':'tiller-proxy','require_model_lock':True,'model_options':{'reasoning':{'enabled':True,'effort':'medium'}}})
path='/v1/runs/'+run['run_id'];status={}
try:
    deadline=time.monotonic()+180
    while time.monotonic()<deadline:
        status=request(path)
        if status['status'] in ['completed','failed','cancelled']:break
        time.sleep(1)
    db=sqlite3.connect('file:/home/tiller-gf/.hermes/state.db?mode=ro',uri=True)
    names=[]
    for (raw,) in db.execute('select tool_calls from messages where session_id=? and tool_calls is not null',(session,)):
        try:names += [c.get('function',{}).get('name') for c in json.loads(raw)]
        except (ValueError,TypeError):pass
    result={'status':status.get('status'),'tools_called':names,'agent_reported_success':'QA_DONE' in status.get('output','')}
    print(json.dumps(result),flush=True)
    assert status.get('status')=='completed' and all(n in names for n in ['skills_list','session_search','todo']) and result['agent_reported_success'],'Private tool check incomplete'
finally:
    if status.get('status') not in ['completed','failed','cancelled']:request(path+'/stop',{})
