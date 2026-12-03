"""Run on the VPS via Python stdin. Never print credentials or personal memory."""
import json
import pathlib
import shlex
import sqlite3
import subprocess
import time
import uuid

home = pathlib.Path('/home/tiller-gf/.hermes')
env = {}
for line in pathlib.Path('/etc/tiller-gf/private.env').read_text().splitlines():
    if '=' in line and not line.startswith('#'):
        key, value = line.split('=', 1)
        env[key] = shlex.split(value)[0] if value else ''
pid = subprocess.check_output(['systemctl', 'show', '-p', 'MainPID', '--value', 'tiller-gf.service'], text=True).strip()
worker = '''import json,sys,urllib.request
p=json.load(sys.stdin)
r=urllib.request.Request('http://127.0.0.1:8662'+p['path'], data=json.dumps(p['body']).encode() if p['body'] is not None else None, headers={'Authorization':'Bearer '+p['key'],'Content-Type':'application/json'})
with urllib.request.urlopen(r,timeout=20) as response: print(response.read().decode())
'''
def request(path, body=None):
    payload = {'path':path, 'body':body, 'key':env['TILLER_HERMES_KEY']}
    result = subprocess.run(['nsenter','-t',pid,'-n','/usr/bin/python3','-c',worker], input=json.dumps(payload), text=True, capture_output=True, timeout=25)
    if result.returncode: raise RuntimeError('Private API request failed (details suppressed)')
    return json.loads(result.stdout)

def run(prompt, tools=True):
    session = 'tiller-probe-memory-' + uuid.uuid4().hex
    body = {'input':prompt, 'session_id':session, 'model':'bedrock/us.openai.gpt-6-astra', 'provider':'tiller-proxy', 'require_model_lock':True, 'model_options':{'reasoning':{'enabled':True,'effort':'medium'}}}
    if not tools: body['tool_choice'] = 'none'
    created = request('/v1/runs', body)
    path = '/v1/runs/' + created['run_id']
    try:
        deadline = time.monotonic() + 260
        next_progress = time.monotonic() + 30
        while time.monotonic() < deadline:
            status = request(path)
            if status['status'] == 'completed': return session, status
            if status['status'] in ['failed','cancelled','interrupted']: raise RuntimeError('Memory canary run '+status['status'])
            if time.monotonic() >= next_progress:
                print(json.dumps({'stage':'waiting','status':status['status']}), flush=True)
                next_progress = time.monotonic() + 30
            time.sleep(1)
        raise RuntimeError('Memory canary timed out')
    finally:
        if 'status' not in locals() or status['status'] not in ['completed','failed','cancelled','interrupted']:
            request(path+'/stop', {})

def snapshot():
    return {p.name:p.read_text() for p in (home/'memories').glob('*.md')}

marker = 'TILLER_QA_' + uuid.uuid4().hex[:12]
value = 'violet-lantern-' + uuid.uuid4().hex[:10]
before = snapshot()
try:
    session, saved = run(f'Temporary memory persistence QA, not a personal preference. Use the memory tool to add exactly one entry to MEMORY.md (not USER.md): {marker} = {value}. Preserve all existing entries. Reply only SAVED after the tool succeeds.')
    persisted = any(marker in text and value in text for text in snapshot().values())
    db = sqlite3.connect('file:'+str(home/'state.db')+'?mode=ro', uri=True)
    calls = []
    for (raw,) in db.execute('select tool_calls from messages where session_id=? and tool_calls is not null', (session,)):
        try: calls += json.loads(raw)
        except (ValueError, TypeError): pass
    used_tool = any(c.get('function',{}).get('name') == 'memory' for c in calls)
    print(json.dumps({'stage':'save','persisted':persisted,'memory_tool_called':used_tool}), flush=True)
    if not persisted: raise RuntimeError('QA entry was not persisted')
    _, recalled = run(f'From persistent memory, what is the value for temporary QA key {marker}? Reply only with that value. Do not guess. Do not save anything.', tools=False)
    print(json.dumps({'stage':'fresh_session_recall','matched':recalled.get('output','').strip()==value,'runtime_model':recalled.get('runtime',{}).get('model')}), flush=True)
finally:
    if any(marker in text for text in snapshot().values()):
        run(f'Use the memory tool to remove only the temporary QA entry containing {marker} from MEMORY.md. Preserve all other memories and USER.md. Reply only REMOVED after success.')
    after = snapshot()
    removed = all(marker not in text for text in after.values())
    unchanged = all(after.get(name,'') == content for name,content in before.items()) and all(not content.strip() for name,content in after.items() if name not in before)
    print(json.dumps({'stage':'cleanup','qa_entry_removed':removed,'existing_memory_unchanged':unchanged}), flush=True)
    if not removed or not unchanged: raise RuntimeError('Memory cleanup requires inspection; no bulk restore attempted')
