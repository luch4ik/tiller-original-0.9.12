"""Run on VPS; test only a fresh synthetic document/chat and public example.com."""
import importlib.util
import json
from pathlib import Path
import time
import httpx

spec=importlib.util.spec_from_file_location('activation','/opt/tiller-releases/current/scripts/activate-shared.py')
a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)
w=next(w for w in json.loads(Path('/opt/tiller-releases/current/docs/ops/workspaces.json').read_text())['workspaces'] if w['id']=='gf')
with httpx.Client(base_url='https://gf.example.invalid',headers={'Authorization':'Bearer '+a.credential(w)},timeout=40) as client:
    def rpc(method,params):
        r=client.post('/api/rpc',json={'method':method,'params':params});r.raise_for_status();return r.json()['result']
    identity=client.get('/api/workspace').json()
    caps=client.get('/api/capabilities').json()
    upload=client.post('/api/upload?name=workspace-qa.txt',content=b'Synthetic workspace document. Verification word: violet-bicycle.',headers={'content-type':'application/octet-stream'})
    upload.raise_for_status();path=upload.json()['path']
    thread=rpc('thread/start',{'engine':'hermes'})['thread']['id']
    prompt='Synthetic capability QA. Call private_document_read on '+path+'. Then call private_web action read url https://example.com. Do not call other tools, write memory or change files. Report QA_SCOPE_OK and the verification word only if both calls succeed; otherwise report the errors.'
    rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':prompt}]})
    success=False;items=[]
    for _ in range(120):
        time.sleep(1)
        items=[i for t in rpc('thread/resume',{'threadId':thread})['thread']['turns'] for i in t.get('items',[])]
        replies=[i.get('text','') for i in items if i.get('type')=='agentMessage']
        if any('QA_SCOPE_OK' in text and 'violet-bicycle' in text for text in replies):success=True;break
        if replies and any('unsupported result type' in text.lower() for text in replies):break
    tools=[i.get('tool',i.get('name')) for i in items if i.get('type')=='mcpToolCall']
    print(json.dumps({'workspace':identity,'defaultModel':caps.get('defaultModel'),'rename':caps.get('rename'),'scoped_document_and_web':success,'tools':tools}),flush=True)
    if not success:rpc('turn/interrupt',{'threadId':thread})
    rpc('thread/archive',{'threadId':thread})
    assert success,'Scoped tool test incomplete'
