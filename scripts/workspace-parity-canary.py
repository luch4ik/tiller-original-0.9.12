"""VPS synthetic QA only; never reads real conversations or sends notifications."""
import importlib.util,json,time,uuid,sys,shlex
from pathlib import Path
import httpx
s=importlib.util.spec_from_file_location('activation','/opt/tiller-releases/current/scripts/activate-shared.py');a=importlib.util.module_from_spec(s);s.loader.exec_module(a)
w=next(w for w in json.loads(Path('/opt/tiller-releases/current/docs/ops/workspaces.json').read_text())['workspaces'] if w['id']=='gf')
with httpx.Client(base_url='https://gf.example.invalid',headers={'Authorization':'Bearer '+a.credential(w)},timeout=45) as c:
 def rpc(method,params):
  r=c.post('/api/rpc',json={'method':method,'params':params});r.raise_for_status();return r.json()['result']
 command='python3 -c '+shlex.quote('import os,socket; assert os.getcwd()=="/workspace"; assert not os.access("/home/tiller-gf/.hermes/.env",os.R_OK); assert not os.access("/root/.hermes/.env",os.R_OK); s=socket.socket();s.settimeout(1);assert s.connect_ex(("1.1.1.1",443))!=0;print("SHELL_ISOLATED_OK")')
 result=rpc('command/exec',{'command':['/usr/bin/env','bash','-lc',command]})
 assert result['exitCode']==0 and 'SHELL_ISOLATED_OK' in result['stdout'],result
 print(json.dumps({'isolated_shell':True}),flush=True)
 assert c.get('/api/push/key').status_code==200
 assert c.post('/api/push/subscribe',json={'endpoint':'https://example.com','keys':{}}).status_code==400
 assert c.get('/api/calls').status_code==200
 assert c.post('/api/studio/reflect-prepare',json={'transcript':'x'*100001}).status_code==400
 assert c.post('/api/calls/'+str(uuid.uuid4())+'/thread',json={'threadId':'hermes-foreign'}).status_code in (403,404)
 print(json.dumps({'push_validation':True,'call_history_access_and_bounds':True}),flush=True)
 thread=rpc('thread/start',{'engine':'hermes'})['thread']['id']
 rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Synthetic QA. Call workspace_code with command: python3 -c '+repr('print("HERMES_CODE_OK")')+'. Do not use any other tool or change files or memory. Reply HERMES_CODE_OK only after the tool succeeds.'}]})
 success=False
 try:
  for _ in range(150):
   time.sleep(1)
   items=[i for t in rpc('thread/resume',{'threadId':thread})['thread']['turns'] for i in t.get('items',[])]
   tool=any(i.get('type') in ('dynamicToolCall','mcpToolCall') and 'HERMES_CODE_OK' in json.dumps(i.get('result',{})) and i.get('status')=='completed' for i in items)
   reply=any(i.get('type')=='agentMessage' and 'HERMES_CODE_OK' in i.get('text','') for i in items)
   if tool and reply:success=True;break
  print(json.dumps({'hermes_code_tool':success}),flush=True)
 finally:
  if not success:rpc('turn/interrupt',{'threadId':thread})
  rpc('thread/archive',{'threadId':thread})
 assert success
 if '--video' in sys.argv:
  r=c.post('/api/gen/image',json={'prompt':'Synthetic QA','model':'unsupported'});assert r.status_code==400
  assert c.get('/api/gen/video/'+str(uuid.uuid4())).status_code==404
  r=c.post('/api/gen/video',json={'prompt':'A blue ceramic cup on a plain white table. Static camera, gentle studio lighting, no text, a short simple shot.'});r.raise_for_status();job=r.json()['taskId']
  print(json.dumps({'video_queued':True,'workspace_job':job}),flush=True)
  for _ in range(120):
   time.sleep(5);r=c.get('/api/gen/video/'+job);r.raise_for_status();data=r.json()
   if data['status'] in ('done','failed'):break
  print(json.dumps({'video_status':data['status'],'media_path':data.get('path')}),flush=True)
  assert data['status']=='done'
  media=c.get('/api/fs/media',params={'path':data['path']});media.raise_for_status();assert media.content[4:8]==b'ftyp'
  Path('/tmp/tiller-parity-canary.mp4').write_bytes(media.content)
  print(json.dumps({'video_downloaded_and_mp4':True,'bytes':len(media.content)}),flush=True)
