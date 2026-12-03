import type {OrbSignal, OrbState} from './dotOrb';
import {sendVoiceReceipt} from './voiceReceipt';
export type Caption = {id:string;speaker:'You'|'Tiller';text:string;complete:boolean;interrupted?:boolean};
/** `working` counts workspace tool calls in flight; `progress` is the assistant's latest note while one runs. */
export type VoiceState = {active:boolean;phase:string;muted:boolean;captions:Caption[];responding?:boolean;error?:string;working?:number;progress?:string;audioBlocked?:boolean};
export type VoiceLevels = {input:number;output:number;brightness:number;low?:number;mid?:number;high?:number;inLow?:number;inMid?:number;inHigh?:number};
export const idleVoice:VoiceState = {active:false,phase:'Ready',muted:false,captions:[]};
/**
 * Phase → dot-orb behaviour. Interruption is a snap the orb resolves itself; a
 * workspace tool call in flight shows as `working` unless Tiller is speaking over it.
 */
export function orbStateOf(state:VoiceState, interrupted=false):OrbState {
  if(!state.active)return 'idle';
  if(interrupted)return 'interrupted';
  if(state.phase==='Connecting…')return 'connecting';
  if(state.phase==='Speaking')return 'speaking';
  if((state.working ?? 0)>0)return 'working';
  return state.phase==='Thinking'?'thinking':'listening';
}
export function orbSignalOf(levels:VoiceLevels):OrbSignal {
  return {input:levels.input,output:levels.output,low:levels.low,mid:levels.mid,high:levels.high,inLow:levels.inLow,inMid:levels.inMid,inHigh:levels.inHigh};
}
export function captionEvent(captions:Caption[], event:Record<string,unknown>):Caption[] {
  const type=String(event.type || '');
  const input=type.startsWith('conversation.item.input_audio_transcription.');
  if(!input && !type.startsWith('response.output_audio_transcript.') && !type.startsWith('response.audio_transcript.'))return captions;
  const complete=type.endsWith('.done') || type.endsWith('.completed');
  const text=complete?event.transcript:event.delta;
  if(typeof text!=='string' || typeof event.item_id!=='string')return captions;
  const id=(input?'you:':'ai:')+event.item_id, previous=captions.find(c=>c.id===id);
  if(previous?.interrupted || (previous?.complete && !complete))return captions;
  const next:Caption={id,speaker:input?'You':'Tiller',text:(complete?text:(previous?.text || '')+text).slice(-8000),complete};
  return (previous?captions.map(c=>c.id===id?next:c):[...captions,next]).slice(-24);
}
/** OpenAI-compatible WebRTC events. Audio-buffer events, not response.done, own speaking. */
export function voiceEvent(state:VoiceState,event:Record<string,any>):VoiceState {
  const captions=captionEvent(state.captions,event);
  const resting=state.muted?'Muted':'Listening';
  switch(event.type){
    case 'session.created': return {...state,captions,phase:resting};
    case 'response.created': return {...state,captions,responding:true,phase:'Thinking'};
    case 'response.done': return {...state,captions,responding:false,phase:state.phase==='Thinking'?resting:state.phase};
    case 'input_audio_buffer.speech_started':
      return {...state,phase:resting,captions:captions.map(c=>c.speaker==='Tiller'&&!c.complete?{...c,complete:true,interrupted:true}:c)};
    case 'input_audio_buffer.speech_stopped': return {...state,captions,phase:'Thinking'};
    case 'output_audio_buffer.started': return {...state,captions,phase:'Speaking'};
    case 'output_audio_buffer.stopped': case 'output_audio_buffer.cleared': return {...state,captions,phase:resting};
    default: return captions===state.captions?state:{...state,captions};
  }
}

/**
 * Mic frames for the socket transport. 4096 samples (~85 ms at 48 kHz) keeps
 * message traffic low while still letting a vendor's server VAD hear the end
 * of a turn promptly.
 */
const CAPTURE_WORKLET=`class TillerCapture extends AudioWorkletProcessor{
  constructor(){super();this.pending=new Float32Array(0);}
  process(inputs){const channel=inputs[0]&&inputs[0][0];if(!channel)return true;
    const merged=new Float32Array(this.pending.length+channel.length);
    merged.set(this.pending);merged.set(channel,this.pending.length);
    if(merged.length>=4096){this.port.postMessage(merged.slice(0,4096));this.pending=merged.slice(4096);}
    else this.pending=merged;
    return true;}
}
registerProcessor('tiller-capture',TillerCapture);`;
/** PCM16 little-endian to base64, chunked so a long frame cannot blow the stack. */
function base64Pcm16(pcm:Int16Array):string{
  const bytes=new Uint8Array(pcm.buffer,pcm.byteOffset,pcm.byteLength);
  let binary='';
  for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
  return btoa(binary);
}

/** How long a WebRTC 'disconnected' may last before the call is treated as lost. */
export const DISCONNECT_GRACE_MS=5000;
/** One explicit call; tickets/tokens never enter persistent storage. */
export class ChatVoice {
  state:VoiceState={...idleVoice};
  levels:VoiceLevels={input:0,output:0,brightness:0};
  private pc?:RTCPeerConnection;
  private stream?:MediaStream;
  private context?:AudioContext;
  private dc?:RTCDataChannel;
  private token?:string;
  private abort?:AbortController;
  private timer?:ReturnType<typeof setTimeout>;
  /** A WebRTC 'disconnected' is often a network handoff: the call ends only if it has not recovered by then. */
  private grace?:ReturnType<typeof setTimeout>;
  private meter?:ReturnType<typeof setInterval>;
  private epoch=0;
  private turn=0;
  private transcript: {id:string;role:'user'|'assistant';text:string}[]=[];
  async resumeAudio() {
    try { await this.context?.resume(); await this.playback?.resume(); await this.audio.play(); this.emit({audioBlocked:false}); }
    catch { this.emit({audioBlocked:true}); }
  }
  /** Set by a barge-in; the orb snaps once and settles back to listening. */
  interruptedAt=0;
  /** Responses that carried a tool call: their spoken text is not a direct answer. */
  private toolResponses=new Set<string>();
  constructor(private update:(state:VoiceState)=>void, private audio:HTMLAudioElement){}
  private emit(patch:Partial<VoiceState>) {this.state={...this.state,...patch};this.update(this.state);}
  /** The socket transport used by lanes WebRTC cannot carry (Gemini, Qwen, ElevenLabs). */
  private voiceSocket?:WebSocket;
  private playback?:AudioContext;
  private playbackGain?:GainNode;
  private playhead=0;
  private sources=new Set<AudioBufferSourceNode>();
  private outputRate=24000;
  /** Playback level for the orb; a socket lane has no remote MediaStream to analyse. */
  private outputAnalyser?:AnalyserNode;
  /** Emits on whichever transport is open; both speak the same event vocabulary. */
  private send(payload:Record<string,unknown>):boolean {
    if(this.dc?.readyState==='open'){this.dc.send(JSON.stringify(payload));return true;}
    if(this.voiceSocket?.readyState===WebSocket.OPEN){this.voiceSocket.send(JSON.stringify(payload));return true;}
    return false;
  }
  private transportOpen(){return this.dc?.readyState==='open' || this.voiceSocket?.readyState===WebSocket.OPEN;}
  /** Barge-in must silence audio already scheduled, not just stop new frames. */
  private clearPlayout(){for(const source of this.sources){try{source.stop();}catch{/* already ended */}}this.sources.clear();this.playhead=0;}
  private playPcm16(encoded:string){
    const playback=this.playback, gain=this.playbackGain;
    if(!playback||!gain)return;
    const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
    const frames=bytes.length>>1;
    if(!frames)return;
    const buffer=playback.createBuffer(1,frames,this.outputRate);
    const channel=buffer.getChannelData(0);const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    for(let i=0;i<frames;i++)channel[i]=view.getInt16(i*2,true)/32768;
    const source=playback.createBufferSource();source.buffer=buffer;source.connect(gain);
    // Keep a small lead: a burst after a stall would otherwise all fire at once and clip.
    this.playhead=Math.max(playback.currentTime+0.03,this.playhead);
    source.start(this.playhead);this.playhead+=buffer.duration;
    this.sources.add(source);source.onended=()=>this.sources.delete(source);
  }
  stop(message='Conversation ended') {
    this.epoch++;this.turn++; clearTimeout(this.timer);clearTimeout(this.grace);clearInterval(this.meter);this.abort?.abort();
    this.stream?.getTracks().forEach(t=>t.stop());this.stream=undefined;
    this.dc?.close();this.pc?.close();this.pc=undefined;this.dc=undefined;
    this.voiceSocket?.close();this.voiceSocket=undefined;this.clearPlayout();
    void this.playback?.close().catch(()=>{});this.playback=undefined;this.playbackGain=undefined;this.outputAnalyser=undefined;
    void this.context?.close().catch(()=>{});this.context=undefined;
    this.audio.pause();this.audio.srcObject=null;this.levels={input:0,output:0,brightness:0};this.toolResponses.clear();
    if(this.token) {
      const epoch=this.epoch;
      void sendVoiceReceipt('end',{callToken:this.token,exchanges:this.transcript}).then(saved=>{
        if(!saved && epoch===this.epoch)this.emit({error:'Some voice captions could not be saved. Keep this conversation open and copy any important captions.'});
      });
    }
    this.transcript=[];
    this.token=undefined;this.emit({active:false,muted:false,responding:false,working:0,progress:undefined,phase:message,error:message==='Conversation ended'?undefined:message});
  }
  /**
   * One event pipeline for both transports. The socket lanes speak exactly the
   * vocabulary the data channel does, so captions, barge-in and the workspace
   * tool loop are shared rather than reimplemented per transport.
   */
  private handleEvent(event:Record<string,any>,epoch:number,post:(path:string,body:unknown)=>Promise<any>,executed:Set<string>){
      if(event.type==='input_audio_buffer.speech_started'){this.turn++;if(this.state.responding||this.state.phase==='Speaking')this.interruptedAt=Date.now();}
      const next=voiceEvent(this.state,event);if(next!==this.state)this.emit(next);
      // Direct exchanges (no tool call) are filed so the thread keeps them after the call.
      if(event.type==='conversation.item.input_audio_transcription.completed' && typeof event.transcript==='string' && event.transcript.trim())this.file('user',event.transcript,event.item_id);
      if((event.type==='response.output_audio_transcript.done'||event.type==='response.audio_transcript.done') && typeof event.transcript==='string' && event.transcript.trim() && !this.state.captions.some(c=>c.id==='ai:'+event.item_id && c.interrupted) && !(typeof event.response_id==='string' && this.toolResponses.has(event.response_id)))this.file('assistant',event.transcript,event.item_id);
      if(event.type==='session.created'){clearTimeout(this.timer);this.timer=setTimeout(()=>this.stop('Ten-minute session limit reached'),600000);}
      if(event.type==='error' && event.error?.code!=='response_cancel_not_active')this.stop('Voice provider reported an error. Try again.');
      if(event.type==='response.function_call_arguments.done' && event.name==='workspace_assistant' && typeof event.call_id==='string' && !executed.has(event.call_id)) {
        if(executed.size>=50){this.stop('Voice session limit reached');return;}executed.add(event.call_id);
        if(typeof event.response_id==='string')this.toolResponses.add(event.response_id);
        const turn=this.turn;void(async()=>{
          // The orb turns to "working" and the stage yields to the conversation, where the run streams.
          this.emit({phase:'Thinking',working:(this.state.working ?? 0)+1,progress:undefined});let output;
          // A long run is narrated: the agent's own commentary as it lands, a
          // short "still working" if there is none. Never over the user's speech.
          const spoken=new Set<string>();let idleTicks=0;
          const narrate=setInterval(()=>{void(async()=>{
            if(epoch!==this.epoch||!this.transportOpen()||this.state.responding||this.state.phase==='Speaking'||turn!==this.turn)return;
            let note='';
            try{const r=await fetch('/api/realtime/workspace-progress?callToken='+encodeURIComponent(this.token||'')+'&callId='+encodeURIComponent(event.call_id),{credentials:'same-origin'});if(r.ok){const body=await r.json();if(body.done)return;note=(body.progress||[]).find((p:string)=>!spoken.has(p))||'';}}catch{/* narration is optional */}
            if(note){spoken.add(note);if(epoch===this.epoch)this.emit({progress:note});}else if(++idleTicks!==2)return;
            if(epoch!==this.epoch||!this.transportOpen()||this.state.responding||turn!==this.turn)return;
            this.send({type:'response.create',response:{tool_choice:'none',instructions:note?'The workspace assistant reports progress: "'+note.slice(0,600).replace(/"/g,'\'')+'". Tell the user in one short spoken sentence, in their language.':'You are still waiting for the workspace assistant. Say one short sentence, in the user\'s language, that you are still on it.'}});
          })();},6000);
          try {const args=JSON.parse(event.arguments);output=(await post('workspace-turn',{callToken:this.token,callId:event.call_id,text:args.text})).output;}
          catch {output='Workspace request could not complete here. Check the conversation before retrying.';}
          finally {clearInterval(narrate);if(epoch===this.epoch)this.emit({working:Math.max(0,(this.state.working ?? 0)-1),progress:undefined});}
          if(epoch!==this.epoch || !this.transportOpen())return;
          this.send({type:'conversation.item.create',item:{type:'function_call_output',call_id:event.call_id,output}});
          // Preserve the tool result, but do not speak an obsolete answer over a newer turn.
          if(turn===this.turn)this.send({type:'response.create',response:{tool_choice:'none'}});
        })();
        }
  }

  private file(role:'user'|'assistant',text:string,id=crypto.randomUUID()){
    if(!this.token)return;
    const entry={id,role,text:text.slice(0,8000)};
    if (!this.transcript.some(e=>e.id===id) && this.transcript.length<400) this.transcript.push(entry);
    void sendVoiceReceipt('transcript',{callToken:this.token,...entry});
  }
  mute(){const track=this.stream?.getAudioTracks()[0];if(!track)return;track.enabled=!track.enabled;this.emit({muted:!track.enabled,...(this.state.phase==='Speaking'?{}:{phase:track.enabled?'Listening':'Muted'})});}
  /** WebRTC owns playout/truncation: never invent an audio_end_ms from wall time. */
  interrupt(){
    if(!this.transportOpen())return;
    this.turn++;this.interruptedAt=Date.now();
    if(this.state.responding)this.send({type:'response.cancel'});
    this.send({type:'output_audio_buffer.clear'});
    // WebRTC truncates its own playout; a socket lane has no such message, so
    // audio already scheduled has to be stopped here or it talks over the user.
    this.clearPlayout();
    this.emit(voiceEvent(this.state,{type:'input_audio_buffer.speech_started'}));
  }
  /** Playout for a socket lane: one context at the lane's own output rate. */
  private startPlayout(){
    if(this.playback)return;
    const playback=new AudioContext();this.playback=playback;
    const gain=playback.createGain();this.playbackGain=gain;gain.connect(playback.destination);
    const analyser=playback.createAnalyser();analyser.fftSize=512;gain.connect(analyser);this.outputAnalyser=analyser;
    void playback.resume().catch(()=>{this.emit({audioBlocked:true});});
  }
  /** Resamples the microphone to the 16 kHz PCM16 the bridge lanes are all configured for. */
  private sendAudio(samples:Float32Array){
    const context=this.context;if(!context)return;
    const ratio=context.sampleRate/16000,count=Math.floor(samples.length/ratio);
    if(!count)return;
    const pcm=new Int16Array(count);
    for(let i=0;i<count;i++){
      const at=i*ratio,low=Math.floor(at),high=Math.min(low+1,samples.length-1),t=at-low;
      pcm[i]=Math.max(-1,Math.min(1,samples[low]*(1-t)+samples[high]*t))*0x7fff;
    }
    this.send({type:'input_audio_buffer.append',audio:base64Pcm16(pcm)});
  }
  private async startCapture(epoch:number){
    const context=this.context,stream=this.stream;
    if(!context||!stream)return;
    const source=context.createMediaStreamSource(stream);
    if(context.audioWorklet){
      const module=URL.createObjectURL(new Blob([CAPTURE_WORKLET],{type:'application/javascript'}));
      try{await context.audioWorklet.addModule(module);}finally{URL.revokeObjectURL(module);}
      if(epoch!==this.epoch)return;
      const node=new AudioWorkletNode(context,'tiller-capture',{numberOfInputs:1,numberOfOutputs:0});
      node.port.onmessage=({data})=>{if(epoch===this.epoch)this.sendAudio(data as Float32Array);};
      source.connect(node);return;
    }
    // No AudioWorklet (older Safari on an insecure origin): capture anyway,
    // through a silent gain so the processor never echoes into the speakers.
    const node=context.createScriptProcessor(4096,1,1);
    node.onaudioprocess=({inputBuffer})=>{if(epoch===this.epoch)this.sendAudio(inputBuffer.getChannelData(0));};
    const silent=context.createGain();silent.gain.value=0;
    source.connect(node);node.connect(silent);silent.connect(context.destination);
  }
  private async startSocket(ticket:{ticket:string;modelDetails?:{id:string;transport?:string}[]},model:string,language:string,epoch:number){
    const url=new URL('/api/realtime/voice',location.href);
    url.protocol=location.protocol==='https:'?'wss:':'ws:';
    url.searchParams.set('ticket',ticket.ticket);
    url.searchParams.set('model',model);
    url.searchParams.set('language',language||'auto');
    const socket=new WebSocket(url);this.voiceSocket=socket;
    const executed=new Set<string>();
    const post=async(path:string,body:unknown)=>{
      const r=await fetch('/api/realtime/'+path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      const result=await r.json();if(!r.ok)throw Error(typeof result.error==='string'?result.error:'Voice request failed');return result;
    };
    await new Promise<void>((resolve,reject)=>{
      socket.onopen=()=>resolve();
      socket.onerror=()=>reject(Error('Voice connection failed. Try again.'));
    });
    if(epoch!==this.epoch){socket.close();return;}
    socket.onmessage=({data})=>{
      if(epoch!==this.epoch || typeof data!=='string' || data.length>256000)return;
      let event:Record<string,any>;try{event=JSON.parse(data);}catch{return;}
      if(!event || typeof event!=='object' || Array.isArray(event))return;
      if(event.type==='session.created'){
        // Each lane reports its own playout rate; assuming 24 kHz would play a
        // 16 kHz lane back at the wrong pitch.
        const rate=Number(/pcm16\/(\d+)/.exec(String(event.session?.audio?.output||''))?.[1]);
        if(rate)this.outputRate=rate;
        if(typeof event.session?.callToken==='string')this.token=event.session.callToken;
        this.startPlayout();
      }
      if(event.type==='response.output_audio.delta' && typeof event.delta==='string')this.playPcm16(event.delta);
      if(event.type==='input_audio_buffer.speech_started')this.clearPlayout();
      this.handleEvent(event,epoch,post,executed);
    };
    socket.onclose=()=>{if(epoch===this.epoch)this.stop('Voice connection closed. Try again.');};
    this.startCapture(epoch);
  }
  async start(threadId:string|null,model:string,language:string,onBound?:(id:string)=>Promise<void>) {
    if(this.state.active)return;
    const epoch=++this.epoch;
    this.emit({active:true,phase:'Connecting…',captions:[],muted:false,audioBlocked:false});
    const abort=new AbortController();this.abort=abort;
    this.timer=setTimeout(()=>this.stop('Connection timed out. Try again.'),35000);
    const post=async(path:string,body:unknown)=>{
      const r=await fetch('/api/realtime/'+path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:abort.signal});
      const result=await r.json();if(!r.ok)throw Error(typeof result.error==='string'?result.error:'Voice request failed');return result;
    };
    try {
      this.context=new AudioContext();await this.context.resume();
      if(epoch!==this.epoch)return;
      const ticket=await post('ticket',{threadId});if(epoch!==this.epoch)return;
      if(onBound && typeof ticket.threadId==='string')await onBound(ticket.threadId);
      if(epoch!==this.epoch)return;
      const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
      if(epoch!==this.epoch){stream.getTracks().forEach(t=>t.stop());return;}
      this.stream=stream;
      // Gemini Live / Qwen-Omni / ElevenLabs speak raw WebSocket + PCM; there
      // is no SDP for them, so they take a different transport entirely.
      const lane=ticket.modelDetails?.find((detail:{id:string;transport?:string})=>detail.id===model);
      if(lane?.transport==='websocket'){await this.startSocket(ticket,model,language,epoch);return;}
      const pc=new RTCPeerConnection();this.pc=pc;
      const input=this.context.createAnalyser();input.fftSize=512;this.context.createMediaStreamSource(stream).connect(input);

      pc.ontrack=event=>{
        if(epoch!==this.epoch)return;
        const remote=new MediaStream([event.track]);this.audio.srcObject=remote;
        void this.audio.play().catch(()=>{if(epoch===this.epoch)this.emit({audioBlocked:true});});
        if(this.context){const analyser=this.context.createAnalyser();analyser.fftSize=512;this.context.createMediaStreamSource(remote).connect(analyser);this.outputAnalyser=analyser;}
      };
      const wave=new Float32Array(512), spectrum=new Uint8Array(256);
      // Loudness with a soft knee: silence gates to 0, ordinary speech lands mid-scale, a raised voice pins 1.
      const level=(rms:number)=>rms<.006?0:Math.min(1,Math.pow((rms-.006)*5,.8));
      const rms=(node:AnalyserNode)=>{node.getFloatTimeDomainData(wave);return level(Math.sqrt(wave.reduce((s,v)=>s+v*v,0)/wave.length));};
      // Three bands do three jobs on the orb — low swells, mid ripples, high brightens — for both voices.
      const band=(from:number,to:number,norm:number)=>{let sum=0;for(let i=from;i<to;i++)sum+=spectrum[i];return Math.min(1,sum/(to-from)/norm);};
      this.meter=setInterval(()=>{
        let brightness=0,low=0,mid=0,high=0,inLow=0,inMid=0,inHigh=0;
        const output=this.outputAnalyser;
        if(output){output.getByteFrequencyData(spectrum);let total=0,weighted=0;spectrum.forEach((v,i)=>{total+=v;weighted+=v*i;});brightness=total?weighted/total/spectrum.length:0;low=band(1,4,150);mid=band(4,24,150);high=band(24,128,150);}
        const heard=this.state.muted?0:rms(input);
        if(heard>0){input.getByteFrequencyData(spectrum);inLow=band(1,4,120);inMid=band(4,24,120);inHigh=band(24,128,110);}
        this.levels={input:heard,output:output?rms(output):0,brightness,low,mid,high,inLow,inMid,inHigh};
      },40);
      stream.getTracks().forEach(t=>pc.addTrack(t,stream));
      const dc=pc.createDataChannel('oai-events');this.dc=dc;const executed=new Set<string>();
      dc.onmessage=({data})=>{
        if(epoch!==this.epoch || typeof data!=='string' || data.length>128000)return;
        let event:Record<string,any>;try{event=JSON.parse(data);}catch{return;}
        if(!event || typeof event!=='object' || Array.isArray(event))return;
        this.handleEvent(event,epoch,post,executed);
      };
      dc.onclose=()=>{if(epoch===this.epoch)this.stop('Voice connection closed. Try again.');};
      pc.onconnectionstatechange=()=>{
        if(epoch!==this.epoch)return;
        clearTimeout(this.grace);
        const s=pc.connectionState;
        if(s==='failed'||s==='closed')this.stop('Voice connection lost. Try again.');
        else if(s==='disconnected')this.grace=setTimeout(()=>{if(epoch===this.epoch && pc.connectionState!=='connected')this.stop('Voice connection lost. Try again.');},DISCONNECT_GRACE_MS);
      };
      await pc.setLocalDescription(await pc.createOffer());
      const answer=await post('call',{ticket:ticket.ticket,model,language,sdp:pc.localDescription?.sdp});
      if(epoch!==this.epoch){if(answer.callToken)void fetch('/api/realtime/end',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({callToken:answer.callToken}),keepalive:true}).catch(()=>{});return;}
      this.token=answer.callToken;await pc.setRemoteDescription({type:'answer',sdp:answer.sdp});
    } catch(error) {if(epoch===this.epoch)this.stop(error instanceof Error?error.message:'Microphone unavailable');}
  }
}
