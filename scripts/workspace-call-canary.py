"""VPS: labelled synthetic call, no recording or private call content used."""
import importlib.util,json,time,uuid
from pathlib import Path
import httpx
s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');a=importlib.util.module_from_spec(s);s.loader.exec_module(a)
workspaces=json.loads(Path('/opt/tiller-releases/current/docs/ops/workspaces.json').read_text())['workspaces']
w=next(w for w in workspaces if w['id']=='gf')
with httpx.Client(base_url='https://gf.example.invalid',headers={'Authorization':'Bearer '+a.credential(w)},timeout=40) as c:
 def rpc(method,params):
  r=c.post('/api/rpc',json={'method':method,'params':params});r.raise_for_status();return r.json()['result']
 contact='Synthetic QA '+uuid.uuid4().hex[:8]
 r=c.post('/api/studio/reflect-prepare',json={'transcript':'Alex: Could we meet Tuesday at 10? Sam: Yes, I will send the agenda Monday. Alex: Thank you.','file':'synthetic-qa-no-real-call.txt','contact':contact,'preset':'full'});r.raise_for_status();prepared=r.json()
 assert prepared['provider']=='hermes' and prepared['model']
 thread=rpc('thread/start',{'engine':'hermes','model':prepared['model'],'modelProvider':'hermes'})['thread']['id']
 success=False
 try:
  rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':prepared['prompt']}]})
  r=c.post('/api/calls/'+prepared['callId']+'/thread',json={'threadId':thread});r.raise_for_status();assert r.json()['ok']
  for _ in range(120):
   time.sleep(1)
   turns=rpc('thread/resume',{'threadId':thread})['thread']['turns']
   replies=[i.get('text','') for t in turns for i in t.get('items',[]) if i.get('type')=='agentMessage']
   if any(len(x)>100 for x in replies) and any(t.get('status')=='completed' for t in turns):success=True;break
  rows=c.get('/api/calls').json()['calls'];row=next(x for x in rows if x['id']==prepared['callId'])
  assert row['threadId']==thread and row['contact']==contact
  owner=next(w for w in workspaces if w['id']=='owner');status,body=a.request(owner,'/api/calls');assert status==200 and all(x['id']!=row['id'] for x in body['calls'])
  print(json.dumps({'call_analysis_completed':success,'history_link':True,'owner_history_excludes_gf_call':True,'synthetic_call_id':row['id']}),flush=True)
 finally:
  if not success:rpc('turn/interrupt',{'threadId':thread})
  rpc('thread/archive',{'threadId':thread})
 assert success
