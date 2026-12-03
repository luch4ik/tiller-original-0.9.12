const el = id => document.getElementById(id);
const args = new URLSearchParams(location.hash.slice(1));
const ticket = args.get('ticket');
const boundThread = args.get('thread');
const models = (args.get('models') || '').split(',').filter(Boolean);
history.replaceState(null, '', location.pathname);
let details = [];
try { const value = JSON.parse(args.get('details') || '[]'); if(Array.isArray(value)) details = value; } catch {}
for (const model of models) {
  const detail = details.find(d => d.id === model);
  const option = document.createElement('option'); option.value = model;
  option.textContent = (detail?.label || model.split('/').at(-1)) +
    (detail?.health?.status === 'failed' ? ' — last connection failed' : detail?.health?.status === 'connected' ? ' — connected recently' : ' — not checked this server session');
  el('model').append(option);
}
const preferred = models.find(model => details.find(d => d.id === model)?.health?.status === 'connected') || models.find(model => details.find(d => d.id === model)?.health?.status !== 'failed');
if(preferred) el('model').value = preferred;
let peer, stream, events, abort, timer, grace, epoch = 0, turn = 0, used = false;
let callToken;
const savedCaptions = new Map();
async function receipt(route, body) {
  const payload=JSON.stringify(body);
  for(let attempt=0;attempt<3;attempt++) {
    try {
      const r=await fetch('/api/realtime/'+route,{method:'POST',headers:{'content-type':'application/json'},body:payload,keepalive:new TextEncoder().encode(payload).length<48000,signal:AbortSignal.timeout(8000)});
      if(r.ok)return true;
      if(r.status===401||r.status===400)return false;
    } catch {}
    if(attempt<2)await new Promise(resolve=>setTimeout(resolve,500*2**attempt));
  }
  return false;
}
const executed = new Set();
let captions=[];
function caption(event){
  const type=event.type||'',input=type.startsWith('conversation.item.input_audio_transcription.');
  const output=type.startsWith('response.output_audio_transcript.')||type.startsWith('response.audio_transcript.');
  if(type==='input_audio_buffer.speech_started')captions=captions.map(c=>c.speaker==='Tiller'&&!c.complete?{...c,complete:true,interrupted:true}:c);
  if((input||output)&&typeof event.item_id==='string'){
    const complete=type.endsWith('.done')||type.endsWith('.completed'),text=complete?event.transcript:event.delta;
    const id=(input?'you:':'ai:')+event.item_id,previous=captions.find(c=>c.id===id);
    if(typeof text==='string'&&!previous?.interrupted&&!(previous?.complete&&!complete)){
      const row={id,speaker:input?'You':'Tiller',text:(complete?text:(previous?.text||'')+text).slice(-8000),complete};
      captions=(previous?captions.map(c=>c.id===id?row:c):[...captions,row]).slice(-24);
      if(complete && callToken && savedCaptions.size<400 && !savedCaptions.has(id)) {
        const entry={id,role:input?'user':'assistant',text:row.text};
        savedCaptions.set(id,entry);void receipt('transcript',{callToken,...entry});
      }
    }
  }
  el('transcript').textContent=captions.slice(-4).map(c=>c.speaker+(c.interrupted?' · interrupted':'')+': '+c.text).join(String.fromCharCode(10,10));
}
try {if(boundThread)localStorage.setItem('tiller.threadId',JSON.stringify(boundThread));} catch {}
function end(message = 'Conversation ended. Open voice again in Tiller to start another call.') {
  if(callToken) {
    void receipt('end',{callToken,exchanges:[...savedCaptions.values()]}).then(ok=>{if(!ok)el('status').textContent='Call ended. Some captions could not be saved; copy any important text below.';});
    callToken=null;
  }
  epoch++; clearTimeout(timer); clearTimeout(grace); abort?.abort();
  stream?.getTracks().forEach(track => track.stop()); stream = null;
  events?.close(); peer?.close(); peer = null; events = null;
  el('audio').srcObject = null; el('mute').disabled = true; el('stop').disabled = true;
  el('start').disabled = used; el('model').disabled = used; el('language').disabled = used;
  el('status').textContent = message;
}
if (!ticket || !models.length) { el('start').disabled = true; el('status').textContent = 'Open realtime voice from Tiller. This page requires a short-lived voice link.'; }
el('stop').onclick = () => end();
el('mute').onclick = () => {
  const track = stream?.getAudioTracks()[0]; if (!track) return;
  track.enabled = !track.enabled; el('mute').textContent = track.enabled ? 'Mute' : 'Unmute';
};
document.addEventListener('visibilitychange', () => { if (document.hidden && (peer || stream)) end(); });
window.addEventListener('pagehide', () => end());
el('start').onclick = async () => {
  const generation = ++epoch; used = true; el('start').disabled = true; el('stop').disabled = false;
  el('model').disabled = true; el('language').disabled = true; el('status').textContent = 'Connecting…';
  abort = new AbortController(); timer = setTimeout(() => end('Connection timed out. Reopen voice from Tiller.'), 35_000);
  try {
    const mic = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
    if (generation !== epoch) { mic.getTracks().forEach(t => t.stop()); return; }
    stream = mic; const pc = new RTCPeerConnection(); peer = pc;
    pc.ontrack = event => { if(generation!==epoch)return; el('audio').srcObject = new MediaStream([event.track]); el('audio').play().catch(() => { if(generation===epoch)el('status').textContent = 'Tap Play to hear replies.'; }); };
    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
    const dc = pc.createDataChannel('oai-events'); events = dc;
    dc.onmessage = ({data}) => {
      if (generation !== epoch || typeof data !== 'string' || data.length > 128000) return;
      let event; try { event = JSON.parse(data); } catch { return; }
      if(!event || typeof event!=='object' || Array.isArray(event))return;
      caption(event);
      if(event.type==='input_audio_buffer.speech_started'){turn++;el('status').textContent='Listening';}
      if(event.type==='input_audio_buffer.speech_stopped')el('status').textContent='Thinking';
      if(event.type==='output_audio_buffer.started')el('status').textContent='Speaking';
      if(['output_audio_buffer.stopped','output_audio_buffer.cleared'].includes(event.type))el('status').textContent='Listening';
      if (event.type === 'response.function_call_arguments.done' && event.name === 'workspace_assistant' && !executed.has(event.call_id)) {
        executed.add(event.call_id);
        if(executed.size>50){end('Voice session limit reached.');return;}
        const requestedTurn=turn;
        void (async()=>{
          let output;
          el('status').textContent='Your workspace assistant is working…';
          try {
            const input=JSON.parse(event.arguments);
            const r=await fetch('/api/realtime/workspace-turn',{method:'POST',headers:{'content-type':'application/json'},
              body:JSON.stringify({callToken,callId:event.call_id,text:input.text}),signal:AbortSignal.timeout(130000)});
            const body=await r.json();output=body.output || body.error || 'Workspace response unavailable.';
          } catch {output='Workspace request could not complete here. Return to the conversation to check it.';}
          if(generation!==epoch || dc.readyState!=='open')return;
          dc.send(JSON.stringify({type:'conversation.item.create',item:{type:'function_call_output',call_id:event.call_id,output}}));
          // Read the Hermes result without creating a second Hermes request.
          if(requestedTurn===turn){dc.send(JSON.stringify({type:'response.create',response:{tool_choice:'none'}}));
          el('status').textContent='Listening — workspace conversation connected';}
        })();
      }
      if (event.type === 'session.created') { clearTimeout(timer); timer = setTimeout(() => end('Ten-minute session limit reached.'), 600_000); el('status').textContent = 'Listening — you can interrupt aloud'; el('mute').disabled = false; }
      if (event.type === 'error') end('Voice provider reported an error. Reopen voice from Tiller.');
    };
    dc.onclose = () => { if (generation === epoch) end('Voice connection closed.'); };
    pc.onconnectionstatechange = () => {
      if (generation !== epoch) return;
      clearTimeout(grace);
      // 'disconnected' is often a network handoff: give it 5 s to come back before ending; 'failed'/'closed' end at once.
      const s = pc.connectionState;
      if (s === 'failed' || s === 'closed') end('Voice connection lost.');
      else if (s === 'disconnected') grace = setTimeout(() => { if (generation === epoch && pc.connectionState !== 'connected') end('Voice connection lost.'); }, 5000);
    };
    await pc.setLocalDescription(await pc.createOffer());
    const response = await fetch('/api/realtime/call', {method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({ticket,model:el('model').value,language:el('language').value,sdp:pc.localDescription.sdp}),signal:abort.signal});
    const body = await response.json(); if (!response.ok) throw new Error(body.error || 'Voice connection failed.');
    if (generation !== epoch) {
      if(body.callToken) void fetch('/api/realtime/end',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({callToken:body.callToken}),keepalive:true}).catch(()=>{});
      return;
    }
    callToken=body.callToken;
    await pc.setRemoteDescription({type:'answer',sdp:body.sdp});
  } catch (error) { if (generation === epoch) end(error.message || 'Microphone or voice connection unavailable.'); }
};
