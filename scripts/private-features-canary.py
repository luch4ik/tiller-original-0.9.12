"""Run on new VPS: synthetic private tests; only booleans and QA output leave it."""
import base64, hashlib, hmac, json, pathlib, secrets, shlex, sqlite3, subprocess, time, urllib.request, urllib.error, zlib, struct
env={}
for line in pathlib.Path('/etc/tiller-gf/private.env').read_text().splitlines():
    if '=' in line and not line.startswith('#'):
        k,v=line.split('=',1);env[k]=shlex.split(v)[0] if v else ''
payload='ts1.'+str(int(time.time()*1000)+600000)+'.'+secrets.token_urlsafe(18)
token=payload+'.'+base64.urlsafe_b64encode(hmac.new(env['TILLER_TOKEN'].encode(),payload.encode(),hashlib.sha256).digest()).decode().rstrip('=')
def request(path,body=None,raw=None,auth=True):
    headers={'content-type':'application/octet-stream' if raw else 'application/json'}
    if auth: headers['Authorization']='Bearer '+token
    req=urllib.request.Request('https://gf.example.invalid'+path,data=raw if raw else json.dumps(body).encode() if body is not None else None,headers=headers)
    try:
        with urllib.request.urlopen(req,timeout=55) as r:return r.status,json.load(r)
    except urllib.error.HTTPError as e:
        try: body=json.load(e)
        except Exception: body={}
        # Only return locally; callers choose safe diagnostics, never raw bodies.
        return e.code,body
def rpc(method,params):
    code,b=request('/api/rpc',{'method':method,'params':params})
    assert code==200 and 'result' in b,'RPC failed '+method
    return b['result']
print(json.dumps({'auth':request('/api/session')[0]==200,'anonymous_denied':request('/api/models',auth=False)[0]==401,
    'owner_files_denied':request('/api/fs/media?path=/root/.hermes/config.yaml')[0]==403,
    'owner_ping_denied':request('/api/ping',{'id':'anything','provider':'claude'})[0]==403,
    'realtime':request('/api/realtime/models')[1]}),flush=True)
code,b=request('/api/ping',{'id':'hermes-agent','provider':'hermes'})
print(json.dumps({'private_exact_model_ping':code==200 and b.get('ok') is True}),flush=True)
thread=rpc('thread/start',{'engine':'hermes'})['thread']['id']
completed=False
try:
    rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Synthetic QA. Immediately call clarify asking me for a photo. After I attach it use vision_analyze and reply only its dominant color in English. Do not use other tools or save memories.'}]})
    deadline=time.monotonic()+180;question=None
    while time.monotonic()<deadline:
        _,b=request('/api/clarifies');question=next((q for q in b.get('clarifies',[]) if q.get('threadId')==thread),None)
        if question:break
        time.sleep(1)
    assert question,'No clarification question'
    def chunk(name,data):return struct.pack('!I',len(data))+name+data+struct.pack('!I',zlib.crc32(name+data)&0xffffffff)
    png=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('!IIBBBBB',64,64,8,2,0,0,0))+chunk(b'IDAT',zlib.compress((b'\0'+b'\0\0\xff'*64)*64))+chunk(b'IEND',b'')
    code,b=request('/api/upload?name=qa-blue.png',raw=png);assert code==200,'Private upload failed'
    code,error=request('/api/clarifies/'+str(question['id']),{'answer':'','attachments':[b['path']]})
    if code != 200:
        message=str(error.get('error',''))
        safe=message if message.startswith(('Hermes attachment upload failed', 'Hermes upload returned', 'Attachment is missing', 'Invalid attachment', 'That question is gone', 'Expected a clarify')) else 'Unclassified error (details suppressed)'
        print(json.dumps({'clarify_http':code,'reason':safe}),flush=True)
    assert code==200,'Private photo clarification failed'
    print(json.dumps({'private_photo_clarification':True}),flush=True)
    deadline=time.monotonic()+180
    while time.monotonic()<deadline:
        result=rpc('thread/resume',{'threadId':thread})
        turns=result['thread'].get('turns',[])
        items=[i for t in turns for i in t.get('items',[])]
        replies=[i.get('text','') for i in items if i.get('type')=='agentMessage']
        if replies:
            completed=True
            print(json.dumps({'vision_blue':any('blue' in r.lower() for r in replies),'tool_items':[{'name':i.get('tool',i.get('name')), 'status':i.get('status')} for i in items if i.get('type')=='mcpToolCall']}),flush=True)
            assert any('blue' in r.lower() for r in replies),'Vision did not confirm blue'
            break
        time.sleep(1)
    assert completed,'Private vision timed out'
    db=sqlite3.connect('file:/home/tiller-gf/.hermes/state.db?mode=ro',uri=True)
    calls=[]
    for (raw,) in db.execute('select tool_calls from messages where session_id=? and tool_calls is not null',(thread.removeprefix('hermes-'),)):
        try:calls += json.loads(raw)
        except (ValueError,TypeError):pass
    names=[c.get('function',{}).get('name') for c in calls]
    print(json.dumps({'vision_tool_called':'vision_analyze' in names,'clarify_tool_called':'clarify' in names}),flush=True)
    assert 'vision_analyze' in names,'Image answer without verified vision tool'
    rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Synthetic cancellation QA. Call clarify immediately asking one short question, then wait. No other tools or memory writes.'}]})
    deadline=time.monotonic()+120
    while time.monotonic()<deadline:
        _,b=request('/api/clarifies')
        if any(q.get('threadId')==thread for q in b.get('clarifies',[])):break
        time.sleep(1)
    else:raise AssertionError('No stop-test clarification')
    rpc('turn/interrupt',{'threadId':thread})
    deadline=time.monotonic()+20
    while time.monotonic()<deadline:
        _,b=request('/api/clarifies')
        if not any(q.get('threadId')==thread for q in b.get('clarifies',[])):
            print(json.dumps({'stopped_clarification_cleared':True}),flush=True)
            break
        time.sleep(1)
    else:raise AssertionError('Stopped clarification is still pending')
finally:
    if not completed:
        try:rpc('turn/interrupt',{'threadId':thread})
        except Exception:pass
    rpc('thread/archive',{'threadId':thread})
