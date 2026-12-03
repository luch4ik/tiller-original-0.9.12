import test from 'node:test';
import assert from 'node:assert/strict';
import {captionEvent,voiceEvent,idleVoice,ChatVoice,orbStateOf} from './realtimeVoice.js';

test('generation done does not end audio playout; buffer stop does',()=>{
  let state=voiceEvent({...idleVoice,active:true},{type:'response.created'});
  state=voiceEvent(state,{type:'output_audio_buffer.started'});
  state=voiceEvent(state,{type:'response.done'});
  assert.equal(state.phase,'Speaking');assert.equal(state.responding,false);
  assert.equal(voiceEvent({...state,muted:true},{type:'output_audio_buffer.stopped'}).phase,'Muted');
});
test('interruption freezes partial captions despite late final events',()=>{
  let state=voiceEvent({...idleVoice,active:true},{type:'response.audio_transcript.delta',item_id:'a',delta:'Hello'});
  state=voiceEvent(state,{type:'input_audio_buffer.speech_started'});
  assert.equal(state.captions[0].interrupted,true);
  state=voiceEvent(state,{type:'response.audio_transcript.done',item_id:'a',transcript:'Hello unheard remainder'});
  assert.equal(state.captions[0].text,'Hello');
});
test('stop is repeatable and resets meters and response state',()=>{
  const audio={pause(){},srcObject:null} as unknown as HTMLAudioElement;
  const voice=new ChatVoice(()=>{},audio);
  voice.levels={input:1,output:1,brightness:1};voice.state.responding=true;
  voice.stop();voice.stop();
  assert.deepEqual(voice.levels,{input:0,output:0,brightness:0});
  assert.equal(voice.state.active,false);assert.equal(voice.state.responding,false);
});

test('voice captions accumulate deltas and replace with final transcript, including RTL',()=>{
  let rows=captionEvent([],{type:'conversation.item.input_audio_transcription.delta',item_id:'1',delta:'של'});
  rows=captionEvent(rows,{type:'conversation.item.input_audio_transcription.delta',item_id:'1',delta:'ום'});
  assert.equal(rows[0].text,'שלום');
  rows=captionEvent(rows,{type:'conversation.item.input_audio_transcription.completed',item_id:'1',transcript:'שלום עולם'});
  assert.equal(rows.length,1);assert.equal(rows[0].text,'שלום עולם');assert.equal(rows[0].speaker,'You');
  assert.deepEqual(captionEvent(rows,{type:'conversation.item.input_audio_transcription.delta',item_id:'1',delta:'late'}),rows);
  rows=captionEvent(rows,{type:'response.output_audio_transcript.delta',item_id:'1',delta:'Hello'});
  assert.equal(rows.length,2);assert.equal(rows[1].speaker,'Tiller');
});
test('voice captions bound memory and ignore unrelated events',()=>{
  assert.deepEqual(captionEvent([],{type:'error',message:'secret'}),[]);
  let rows=captionEvent([],{type:'response.output_audio_transcript.delta',item_id:'0',delta:'x'.repeat(9000)});
  assert.equal(rows[0].text.length,8000);
  for(let i=1;i<40;i++)rows=captionEvent(rows,{type:'response.output_audio_transcript.done',item_id:String(i),transcript:'done'});
  assert.equal(rows.length,24);
});

test('orb behaviour follows the call phase and snaps on interruption',()=>{
  assert.equal(orbStateOf(idleVoice),'idle');
  assert.equal(orbStateOf({...idleVoice,active:true,phase:'Connecting…'}),'connecting');
  assert.equal(orbStateOf({...idleVoice,active:true,phase:'Listening'}),'listening');
  assert.equal(orbStateOf({...idleVoice,active:true,phase:'Muted'}),'listening');
  assert.equal(orbStateOf({...idleVoice,active:true,phase:'Thinking'}),'thinking');
  assert.equal(orbStateOf({...idleVoice,active:true,phase:'Speaking'}),'speaking');
  assert.equal(orbStateOf({...idleVoice,active:true,phase:'Speaking'},true),'interrupted');
});

test('a running workspace tool call shows as working until Tiller speaks over it',async()=>{
  const {orbStateOf}=await import('./realtimeVoice.js');
  const base={active:true,muted:false,captions:[]};
  assert.equal(orbStateOf({...base,phase:'Listening',working:1}),'working');
  assert.equal(orbStateOf({...base,phase:'Thinking',working:1}),'working');
  assert.equal(orbStateOf({...base,phase:'Speaking',working:1}),'speaking');
  assert.equal(orbStateOf({...base,phase:'Thinking',working:0}),'thinking');
  assert.equal(orbStateOf({...base,phase:'Listening'}),'listening');
  assert.equal(orbStateOf({...base,phase:'Listening',working:1},true),'interrupted');
  assert.equal(orbStateOf({...base,active:false,phase:'Listening',working:1}),'idle');
});
