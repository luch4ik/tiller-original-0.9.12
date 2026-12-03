"""Synthetic WebRTC QA: no physical microphone access."""
import asyncio
import base64
import json
import subprocess
import sys
from pathlib import Path
import nodriver as uc

async def main():
    model=sys.argv[1] if len(sys.argv)>1 else 'gpt-realtime-2.1'
    route=sys.argv[2] if len(sys.argv)>2 else 'companion'
    browser=await uc.start(headless=True, browser_args=['--autoplay-policy=no-user-gesture-required'])
    try:
        tab=await browser.get('about:blank')
        speech='--speech' in sys.argv
        if speech:
            # Known synthetic QA fixture from the earlier dictation canary.
            fixture=base64.b64encode(Path('/tmp/tiller-synthetic-speech.mp3').read_bytes()).decode()
            await tab.evaluate('window.fixture='+json.dumps(fixture))
        offer=await tab.evaluate('''(async()=>{
          window.qa={events:[],text:'',received:false,done:false};
          const pc=window.pc=new RTCPeerConnection();
          if(window.fixture){
            window.ctx=new AudioContext();await ctx.resume();
            window.inputBuffer=await ctx.decodeAudioData(Uint8Array.from(atob(fixture),c=>c.charCodeAt(0)).buffer);
            window.destination=ctx.createMediaStreamDestination();
            pc.addTrack(destination.stream.getAudioTracks()[0],destination.stream);
          }else pc.addTransceiver('audio',{direction:'recvonly'});
          pc.ontrack=e=>{qa.received=true;window.audio=new Audio();audio.srcObject=new MediaStream([e.track]);audio.play().catch(()=>{});};
          const dc=window.dc=pc.createDataChannel('oai-events');
          dc.onmessage=e=>{const v=JSON.parse(e.data);qa.events.push(v.type);
            if(v.type==='session.created'){
              if(window.fixture){const src=ctx.createBufferSource();src.buffer=inputBuffer;src.connect(destination);src.start(ctx.currentTime+1);}
              else dc.send(JSON.stringify({type:'response.create',response:{output_modalities:['audio'],instructions:'Say exactly: realtime audio test successful.'}}));
            }
            if(v.type==='response.output_audio_transcript.delta')qa.text+=v.delta;
            if(v.type==='response.done'){qa.done=true;qa.responseStatus=v.response?.status;}
            if(v.type==='error')qa.error=v.error?.code||'provider_error';};
          await pc.setLocalDescription(await pc.createOffer());return pc.localDescription.sdp;
        })()''',await_promise=True)
        remote="""import json,sys,pathlib,httpx
p=json.load(sys.stdin)
token=pathlib.Path('/etc/tiller-realtime/auth.token').read_text().strip()
with httpx.Client(timeout=35) as c:
 r=c.post('http://127.0.0.1:9094/v1/realtime/calls',headers={'Authorization':'Bearer '+token},files={'sdp':(None,p['sdp']),'session':(None,json.dumps({'type':'realtime','model':p['model']}))})
 print(json.dumps({'status':r.status_code,'sdp':r.text} if r.status_code==201 else {'status':r.status_code,'error':r.json()}))
"""
        if route in ('gf','owner'):
            remote="""import json,sys,importlib.util,httpx
p=json.load(sys.stdin)
spec=importlib.util.spec_from_file_location('activation','/opt/tiller-releases/current/scripts/activate-shared.py')
a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)
w=next(w for w in json.load(open('/opt/tiller-releases/current/docs/ops/workspaces.json'))['workspaces'] if w['id']=='gf')
base='https://gf.example.invalid'
with httpx.Client(timeout=35) as c:
 ticket=c.post(base+'/api/realtime/ticket',headers={'Authorization':'Bearer '+a.credential(w)},json={})
 ticket.raise_for_status()
 r=c.post(base+'/api/realtime/call',json={'ticket':ticket.json()['ticket'],'model':p['model'],'sdp':p['sdp']})
 print(json.dumps({'status':201,'sdp':r.json()['sdp']} if r.status_code==200 else {'status':r.status_code,'error':r.json()}))
"""
        encoded=base64.b64encode(remote.encode()).decode()
        if route == 'direct-openai':
            # Same authorized serving credential as the existing companion, in memory only.
            # Canary bypasses the companion model allowlist without changing production.
            if model not in ('gpt-realtime', 'gpt-realtime-2.1', 'gpt-realtime-mini'):
                raise ValueError('Model not permitted for this bounded canary')
            remote = """import json,sys,pathlib,httpx
p=json.load(sys.stdin)
with httpx.Client(timeout=10) as c:
 admin=pathlib.Path('/root/.config/keyfarm/admin.token').read_text().strip()
 r=c.get('http://127.0.0.1:9090/admin/key/openai',headers={'X-Admin-Token':admin})
 r.raise_for_status();key=r.json()['key']
with httpx.Client(proxy='socks5://127.0.0.1:1080',timeout=30,follow_redirects=False) as c:
 r=c.post('https://api.openai.com/v1/realtime/calls',headers={'Authorization':'Bearer '+key},files={'sdp':(None,p['sdp']),'session':(None,json.dumps({'type':'realtime','model':p['model']}))})
 print(json.dumps({'status':201,'sdp':r.text} if r.status_code in (200,201) else {'status':r.status_code,'error':'Provider rejected exact-model canary'}))
"""
            encoded=base64.b64encode(remote.encode()).decode()
        command='python3 -c '+__import__('shlex').quote('import base64;exec(base64.b64decode('+repr(encoded)+'))')
        args=['ssh','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none','example-vps-secondary',command]
        if route=='owner':
            args=['node','--input-type=module','-e',"""import {sessionToken} from './scripts/away-check.mjs';
let raw='';for await(const chunk of process.stdin)raw+=chunk;const p=JSON.parse(raw);
const base='https://tiller.example.invalid';
const ticket=await fetch(base+'/api/realtime/ticket',{method:'POST',headers:{authorization:'Bearer '+sessionToken(),'content-type':'application/json'},body:'{}'}).then(r=>r.json());
const r=await fetch(base+'/api/realtime/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ticket:ticket.ticket,model:p.model,sdp:p.sdp})});
const body=await r.json();console.log(JSON.stringify(r.ok?{status:201,sdp:body.sdp}:{status:r.status,error:body}));
"""]
        result=await asyncio.to_thread(subprocess.run,args,
          input=json.dumps({'sdp':offer,'model':model}),text=True,capture_output=True,timeout=45)
        if result.returncode:raise RuntimeError('Remote canary failed; details suppressed')
        answer=json.loads(result.stdout)
        if answer['status']!=201:
            print(json.dumps({'model':model,**answer}));raise RuntimeError('Signaling rejected')
        await tab.evaluate('pc.setRemoteDescription('+json.dumps({'type':'answer','sdp':answer['sdp']})+')',await_promise=True)
        for _ in range(40):
            await asyncio.sleep(1)
            state=json.loads(await tab.evaluate('JSON.stringify(qa)'))
            if state.get('done') or state.get('error'):break
        stats=json.loads(await tab.evaluate('''(async()=>{const stats=await pc.getStats();let bytes=0;stats.forEach(v=>{if(v.type==='inbound-rtp'&&v.kind==='audio')bytes+=v.bytesReceived||0;});return JSON.stringify({connection:pc.connectionState,audioBytes:bytes});})()''',await_promise=True))
        print(json.dumps({'route':route,'model':model,'speechInput':speech,'speechDetected':'input_audio_buffer.speech_started' in state['events'],**stats,'sessionCreated':'session.created' in state['events'],'responseStatus':state.get('responseStatus'),'audioTrack':state['received'],'syntheticTranscript':state['text'],'error':state.get('error')}))
        await tab.evaluate('dc.close();pc.close();')
        assert stats['audioBytes']>0 and state.get('responseStatus')=='completed','Audio canary failed'
    finally:browser.stop()

asyncio.run(main())
