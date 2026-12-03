"""Exercise the shipped voice page with synthetic audio; never use a real mic."""
import asyncio
import base64
import json
import shlex
import subprocess
import sys
from pathlib import Path
import nodriver as uc

async def evaluate(tab, expression):
    result,error=await tab.send(uc.cdp.runtime.evaluate(expression=expression,return_by_value=True,await_promise=True))
    if error:
        description=getattr(getattr(error,'exception',None),'description','') or ''
        safe=description.splitlines()[0]
        if any(safe.startswith('Error: '+prefix) for prefix in ['rpc ','ticket ','auth ']):
            raise AssertionError(safe)
        raise AssertionError('Browser evaluation failed: '+str(getattr(error,'text','unknown')))
    return result.value

async def main():
    name=sys.argv[1] if len(sys.argv)>1 else 'gf'
    model=sys.argv[2] if len(sys.argv)>2 else 'gpt-realtime-2.1'
    base='https://gf.example.invalid' if name=='gf' else 'https://tiller.example.invalid'
    if name=='gf':
        remote="import importlib.util,json;s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.credential(next(w for w in json.load(open('/opt/tiller-releases/current/docs/ops/workspaces.json'))['workspaces'] if w['id']=='gf')))"
        token=subprocess.check_output(['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary','python3 -c '+shlex.quote(remote)],text=True).strip()
    else:
        token=subprocess.check_output(['node','--input-type=module','-e','import {sessionToken} from "./scripts/away-check.mjs";process.stdout.write(sessionToken())'],text=True).strip()
    fixture=base64.b64encode(Path('/tmp/tiller-synthetic-speech.mp3').read_bytes()).decode()
    browser=await uc.start(headless=True,browser_args=['--autoplay-policy=no-user-gesture-required'])
    try:
        tab=await browser.get(base+'/voice.html?prepare=1')
        await tab.send(uc.cdp.network.set_cookie(name='tiller_session',value=token,url=base,http_only=True,secure=True,same_site=uc.cdp.network.CookieSameSite.LAX))
        link=await evaluate(tab,"""(async()=>{
          const rpc=async(method,params)=>{const r=await fetch('/api/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,params})});const b=await r.json();if(!r.ok||b.error)throw Error('rpc '+method+' '+r.status);return b.result;};
          const created=await rpc('thread/start',{engine:'hermes'});const id=created.thread.id;
          await new Promise(r=>setTimeout(r,1000));
          await rpc('thread/name/set',{threadId:id,name:'Voice QA '+id.slice(-12)});
          const t=await fetch('/api/realtime/ticket',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({threadId:id})}).then(r=>r.json());
          if(!t.ticket)throw Error('ticket unavailable');return {id,url:'/voice.html#'+new URLSearchParams({ticket:t.ticket,thread:id,models:t.models.join(',')})};
        })()""")
        # Inject before the actual module loads; retain the shipped event handler.
        injection="""window.qa={calls:0,outputs:0,audioDone:false,bytes:0,errors:[]};
          const RealPeer=window.RTCPeerConnection;
          window.RTCPeerConnection=class extends RealPeer {
            constructor(...args){super(...args);window.qaPeer=this;}
            createDataChannel(...args){const dc=super.createDataChannel(...args);window.qaDC=dc;
              dc.addEventListener('message',e=>{const v=JSON.parse(e.data);
                if(v.type==='session.created'){qa.toolNames=(v.session.tools||[]).map(t=>t.name);qa.toolChoice=v.session.tool_choice;}
                if(v.type==='response.done')qa.done=true;
                if(v.type==='response.function_call_arguments.done')qa.calls++;
                if(v.type==='response.output_audio_transcript.delta')qa.audioDone=true;
                if(v.type==='error')qa.errors.push(v.error?.code||'provider_error');
                if(v.type==='session.created')setTimeout(()=>{const src=qaCtx.createBufferSource();src.buffer=qaBuffer;src.connect(qaDest);src.start();},1000);
              });return dc;}
          };
          const actualFetch=window.fetch;window.fetch=async(...args)=>{const r=await actualFetch(...args);if(args[0]==='/api/realtime/workspace-turn'){qa.outputs++;qa.workspaceStatus=r.status;}return r;};
          navigator.mediaDevices.getUserMedia=async()=>{
            window.qaCtx=new AudioContext();await qaCtx.resume();
            window.qaBuffer=await qaCtx.decodeAudioData(Uint8Array.from(atob(FIXTURE),c=>c.charCodeAt(0)).buffer);
            window.qaDest=qaCtx.createMediaStreamDestination();return qaDest.stream;
          };
        """.replace('FIXTURE',json.dumps(fixture))
        # Force a document navigation, not a same-document hash update.
        await evaluate(tab,'location.assign('+json.dumps(base+link['url'].replace('/voice.html#','/voice.html?call=1#'))+')')
        await asyncio.sleep(1)
        for _ in range(50):
            if await evaluate(tab,"!!document.getElementById('start') && document.getElementById('model').options.length>0"):break
            await asyncio.sleep(.2)
        await evaluate(tab,injection)
        assert await evaluate(tab,'!!window.qa'), 'Synthetic microphone instrumentation did not load'
        assert await evaluate(tab,'document.getElementById("model").options.length>0'), 'Voice ticket page did not initialize'
        await evaluate(tab,'document.getElementById("model").value='+json.dumps(model)+';document.getElementById("start").click()')
        for _ in range(160):
            await asyncio.sleep(1)
            state=await evaluate(tab,'({...qa,status:document.getElementById("status").textContent})')
            if _%20==0: print(json.dumps({'workspace':name,**state}),flush=True)
            if (state['audioDone'] and state['outputs']) or state['errors'] or any(word in state['status'].lower() for word in ['error', 'rejected', 'unavailable', 'expired', 'invalid', 'failed', 'timed out']):break
        summary=await evaluate(tab,"""(async()=>{let bytes=0;const stats=await qaPeer.getStats();stats.forEach(s=>{if(s.type==='inbound-rtp'&&s.kind==='audio')bytes+=s.bytesReceived||0;});
          document.getElementById('stop').click();return {...qa,bytes,micStopped:qaDest.stream.getTracks().every(t=>t.readyState==='ended')};})()""")
        history=await evaluate(tab,"""(async()=>{const r=await fetch('/api/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method:'thread/resume',params:{threadId:THREAD}})});const b=await r.json();const items=b.result.thread.turns.flatMap(t=>t.items||[]);return {user:items.filter(i=>i.type==='userMessage').length,assistant:items.filter(i=>i.type==='agentMessage').length};})()""".replace('THREAD',json.dumps(link['id'])))
        await evaluate(tab,"fetch('/api/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method:'thread/archive',params:{threadId:"+json.dumps(link['id'])+"}})})")
        print(json.dumps({'workspace':name,'model':model,**summary,'persisted':history}),flush=True)
        assert summary['calls']==1 and summary['workspaceStatus']==200 and summary['audioDone'] and summary['bytes']>0 and summary['micStopped'] and history['user'] and history['assistant'], 'Workspace voice canary failed'
    finally:browser.stop()

asyncio.run(main())
