"""Real image requests on public owner/GF endpoints; synthetic prompts only."""
import importlib.util,json,subprocess,shlex
from pathlib import Path
import httpx
remote="import importlib.util,json;from pathlib import Path;s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');a=importlib.util.module_from_spec(s);s.loader.exec_module(a);w=next(w for w in json.loads(Path('/opt/tiller-releases/current/docs/ops/workspaces.json').read_text())['workspaces'] if w['id']=='gf');print(a.credential(w))"
tokens={'gf':subprocess.check_output(['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary','python3 -c '+shlex.quote(remote)],text=True).strip(),'owner':subprocess.check_output(['node','--input-type=module','-e','import {sessionToken} from "./scripts/away-check.mjs";process.stdout.write(sessionToken())'],text=True)}
paths={};out=Path('artifacts/workspace-parity');out.mkdir(parents=True,exist_ok=True)
for name,base in [('owner','https://tiller.example.invalid'),('gf','https://gf.example.invalid')]:
 with httpx.Client(base_url=base,headers={'Authorization':'Bearer '+tokens[name]},timeout=195) as c:
  for body in [{'prompt':'test','model':'other'},{'prompt':'x'*4001}]:assert c.post('/api/gen/image',json=body).status_code==400
  r=c.post('/api/gen/image',json={'prompt':'A blue ceramic cup on a white table. Simple studio photograph. No text.'});assert r.status_code==200,('image request failed',name,r.status_code)
  data=r.json();assert data['model']=='gpt-image-2';paths[name]=data['path']
  media=c.get('/api/fs/media',params={'path':data['path']});media.raise_for_status();assert media.content[:8]==bytes.fromhex('89504e470d0a1a0a')
  (out/(name+'-v1-image.png')).write_bytes(media.content)
  print(json.dumps({'workspace':name,'model':data['model'],'bytes':len(media.content),'indexed_download':True,'invalid_requests_rejected':True}),flush=True)
with httpx.Client(base_url='https://gf.example.invalid',headers={'Authorization':'Bearer '+tokens['gf']},timeout=20) as c:
 assert c.get('/api/fs/media',params={'path':paths['owner']}).status_code in (403,404)
 print(json.dumps({'gf_cannot_read_owner_image':True}),flush=True)
