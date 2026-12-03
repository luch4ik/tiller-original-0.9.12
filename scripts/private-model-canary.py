"""Exercise two explicitly selected models in disposable private conversations."""
import importlib.util
import json
import time
spec=importlib.util.spec_from_file_location('activation','/opt/tiller-releases/current/scripts/activate-shared.py')
a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)
w=next(w for w in json.load(open('/opt/tiller-releases/current/docs/ops/workspaces.json'))['workspaces'] if w['id']=='gf')
def rpc(method,params):
    code,body=a.request(w,'/api/rpc',{'method':method,'params':params})
    assert code==200 and 'result' in body,'Private RPC failed'
    return body['result']
catalog=a.request(w,'/api/models')[1]['models']
for model in ['hermes-agent','tiller-proxy::bedrock/us.anthropic.claude-sonnet-4-6']:
    assert any(m['id']==model for m in catalog),'Requested model absent'
    thread=rpc('thread/start',{'engine':'hermes','model':model})['thread']['id']
    done=False
    try:
        rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Synthetic model-selection QA. No tools or memory. Reply exactly QA_OK.'}]})
        deadline=time.monotonic()+100
        while time.monotonic()<deadline:
            result=rpc('thread/resume',{'threadId':thread})['thread']
            replies=[i.get('text','') for t in result.get('turns',[]) for i in t.get('items',[]) if i.get('type')=='agentMessage']
            if replies:
                done=True
                print(json.dumps({'selected':model,'replied':any('QA_OK' in r for r in replies)}),flush=True)
                assert any('QA_OK' in r for r in replies),'Unexpected model reply'
                break
            time.sleep(1)
        assert done,'Selected model timed out'
    finally:
        if not done:rpc('turn/interrupt',{'threadId':thread})
        rpc('thread/archive',{'threadId':thread})
