import test from 'node:test';
import assert from 'node:assert/strict';
import { realtimeConfig, VoiceTickets } from './realtime.js';
import {registerRealtime, voiceInstructions, voiceContextBlock} from './realtime.js';
import express from 'express';
import type {AddressInfo} from 'node:net';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('realtime signaling authenticates tickets, pins model and forwards VAD/language without exposing key', async () => {
  const app=express();app.use(express.json());
  let forwarded:any;let attempts=0;
  registerRealtime(app,(req,res,next)=>{if(req.headers.authorization==='Bearer fixture')next();else res.sendStatus(401);},
    {base:'https://voice.example/v1',key:'private-provider-key',models:['voice-model']},
    (async (_url:any,options:any)=>{attempts++;forwarded=JSON.parse(options.body.get('session'));return new Response('v=0\r\nanswer');}) as typeof fetch);
  const server=app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const post=(path:string,body:any,auth=true)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer fixture'}:{})},body:JSON.stringify(body)});
  try {
    assert.equal((await post('/api/realtime/ticket',{},false)).status,401);
    const ticket=await (await post('/api/realtime/ticket',{})).json();
    assert.equal(JSON.stringify(ticket).includes('private-provider-key'),false);
    const body={ticket:ticket.ticket,model:'voice-model',sdp:'v=0\r\noffer',language:'he'};
    const answer=await post('/api/realtime/call',body,false);
    assert.equal(answer.status,200);assert.equal((await answer.json()).sdp,'v=0\r\nanswer');
    assert.equal(forwarded.model,'voice-model');assert.match(forwarded.instructions,/language code he/);
    assert.equal(forwarded.audio.input.turn_detection.interrupt_response,true);
    assert.deepEqual(forwarded.audio.input.transcription,{model:'gpt-4o-mini-transcribe',language:'he'});
    assert.equal((await post('/api/realtime/call',body,false)).status,401);
    const second=await (await post('/api/realtime/ticket',{})).json();
    assert.equal((await post('/api/realtime/call',{...body,ticket:second.ticket,model:'other'})).status,400);
    assert.equal(attempts,1);
    const health=await (await fetch(base+'/api/realtime/models',{headers:{authorization:'Bearer fixture'}})).json();
    assert.equal(health.modelDetails[0].health.status,'connected');
    assert.equal(health.modelDetails[0].evidence,'signaling');
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
test('realtime never borrows chat/image keys or advertises missing transport', () => {
  assert.deepEqual(realtimeConfig({ OPENAI_API_KEY: 'image-only' }).models, []);
  assert.deepEqual(realtimeConfig({ TILLER_REALTIME_KEY: 'test', TILLER_REALTIME_URL: 'http://unsafe', TILLER_REALTIME_MODELS: 'voice' }).models, []);
  assert.deepEqual(realtimeConfig({ TILLER_REALTIME_KEY: 'test', TILLER_REALTIME_MODELS: 'voice,voice,other' }).models, ['voice','other']);
});
test('voice tickets are single-use, bounded, and expire', () => {
  let now = 1; const tickets = new VoiceTickets(() => now);
  const first = tickets.issue(); assert.ok(tickets.consume(first)); assert.equal(tickets.consume(first), false);
  const expired = tickets.issue(); now += 60_001; assert.equal(tickets.consume(expired), false);
  assert.equal(tickets.consume(undefined), false);
  for (let i = 0; i < 20; i++) tickets.issue();
  assert.throws(() => tickets.issue());
});

test('failed exact-model call exposes numeric provider status and never switches models', async () => {
  const app=express();app.use(express.json());let attempts=0;
  registerRealtime(app,(_req,_res,next)=>next(),{base:'https://voice.example/v1',key:'fixture',models:['gpt-realtime-2.1','gpt-realtime-mini']},
    (async()=>{attempts++;return Response.json({upstreamStatus:403,error:'do-not-forward-secret'}, {status:502});}) as typeof fetch);
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const post=(path:string,body:any)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  try {
    const before=await (await fetch(base+'/api/realtime/models')).json();
    assert.equal(before.modelDetails[0].health.status,'untested');
    const ticket=await (await post('/api/realtime/ticket',{})).json();
    const response=await post('/api/realtime/call',{ticket:ticket.ticket,model:'gpt-realtime-2.1',sdp:'v=0 offer'});
    const failure=await response.json();assert.equal(response.status,502);assert.match(failure.error,/403/);
    assert.equal(JSON.stringify(failure).includes('do-not-forward-secret'),false);
    const after=await (await fetch(base+'/api/realtime/models')).json();
    assert.equal(after.modelDetails[0].health.status,'failed');assert.equal(after.modelDetails[0].health.httpStatus,403);
    assert.equal(after.modelDetails[1].health.status,'untested');assert.equal(attempts,1);
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('voice call is pinned to a validated workspace thread; repeated tool calls cannot execute twice', async () => {
  const app=express(); app.use(express.json());
  let turns=0; let forwarded:any; let finish!: (value:string)=>void;
  registerRealtime(app,(req,res,next)=>{if(req.headers.authorization==='Bearer fixture')next();else res.sendStatus(401);},
    {base:'https://voice.example/v1',key:'secret',models:['voice']},
    (async(_url:any,options:any)=>{forwarded=JSON.parse(options.body.get('session'));return new Response('v=0 answer');}) as typeof fetch,
    {bind:async(id)=>{if(id!=='hermes-mine')throw Error('not here');return id;},
      turn:async(id,text)=>{assert.equal(id,'hermes-mine');assert.equal(text,'hello');turns++;return new Promise(resolve=>{finish=resolve;});}});
  const server=app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const post=(path:string,body:any)=>fetch(base+'/api/realtime/'+path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer fixture'},body:JSON.stringify(body)});
  try {
    assert.equal((await post('ticket',{threadId:'hermes-other'})).status,400);
    const ticket=await (await post('ticket',{threadId:'hermes-mine'})).json();
    const call=await (await post('call',{ticket:ticket.ticket,model:'voice',sdp:'v=0 offer'})).json();
    // The voice may answer itself; only workspace matters are delegated.
    assert.equal(forwarded.tool_choice,'auto');
    assert.equal(forwarded.tools[0].name,'workspace_assistant');
    assert.match(forwarded.instructions,/Answer yourself when the user greets you/);
    assert.equal((await post('workspace-turn',{callToken:'wrong',callId:'x',text:'hello'})).status,401);
    const body={callToken:call.callToken,callId:'x',text:'hello',threadId:'hermes-other'};
    const pending=post('workspace-turn',body);
    while(!finish) await new Promise(resolve=>setTimeout(resolve,5));
    // A duplicate of a pending request joins it instead of failing.
    const duplicate=post('workspace-turn',body);
    finish('workspace answer');
    assert.equal((await (await pending).json()).output,'workspace answer');
    assert.equal((await (await duplicate).json()).output,'workspace answer');
    assert.equal((await (await post('workspace-turn',body)).json()).output,'workspace answer');
    assert.equal(turns,1);
    assert.equal((await post('workspace-turn',{...body,text:'changed'})).status,409);
    await post('end',{callToken:call.callToken});
    assert.equal((await post('workspace-turn',body)).status,401);
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('voice call is seeded with recent workspace context and serializes turns with narrated progress', async () => {
  const app=express(); app.use(express.json());
  let forwarded:any; const started:string[]=[]; let release!:()=>void; let noted='';
  const gate=new Promise<void>(resolve=>{release=resolve;});
  registerRealtime(app,(_req,_res,next)=>next(),{base:'https://voice.example/v1',key:'secret',models:['voice']},
    (async(_url:any,options:any)=>{forwarded=JSON.parse(options.body.get('session'));return new Response('v=0 answer');}) as typeof fetch,
    {bind:async(id)=>String(id),
      context:async()=>[{role:'user',content:'remind me about the dentist'},{role:'assistant',content:'Done: Tuesday 9:00.'},{role:'user',content:'x'.repeat(2000)}],
      turn:async(_id,text,onProgress)=>{started.push(text);if(text==='first'){onProgress?.('Looking that up.');await gate;return 'first done';}return 'second done';},
      note:async(_id,text)=>{noted=text;}});
  const server=app.listen(0,'127.0.0.1'); await new Promise<void>(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const post=(path:string,body:any)=>fetch(base+'/api/realtime/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  try {
    const ticket=await (await post('ticket',{threadId:'hermes-mine'})).json();
    const call=await (await post('call',{ticket:ticket.ticket,model:'voice',sdp:'v=0 offer',language:'he'})).json();
    assert.match(forwarded.instructions,/User: remind me about the dentist\nAssistant: Done: Tuesday 9:00\./);
    assert.ok(forwarded.instructions.length<16000);
    assert.equal(forwarded.instructions.includes('x'.repeat(400)),true); // long message clipped, not dropped
    assert.equal(forwarded.instructions.includes('x'.repeat(421)),false);
    const first=post('workspace-turn',{callToken:call.callToken,callId:'a',text:'first'});
    while(!started.includes('first')) await new Promise(resolve=>setTimeout(resolve,5));
    // Second turn while the first runs: accepted and queued, not 429.
    const second=post('workspace-turn',{callToken:call.callToken,callId:'b',text:'second'});
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.deepEqual(started,['first']);
    const progress=await (await fetch(base+'/api/realtime/workspace-progress?callToken='+call.callToken+'&callId=a')).json();
    assert.deepEqual(progress,{progress:['Looking that up.'],done:false});
    release();
    assert.equal((await (await first).json()).output,'first done');
    assert.equal((await (await second).json()).output,'second done');
    assert.deepEqual(started,['first','second']);
    // Direct exchanges are filed into the thread when the call ends; delegated ones are not repeated.
    assert.equal((await post('transcript',{callToken:call.callToken,id:'u1',role:'user',text:'how are you'})).status,204);
    assert.equal((await post('transcript',{callToken:call.callToken,id:'a1',role:'assistant',text:'Doing well, thanks.'})).status,204);
    assert.equal((await post('transcript',{callToken:call.callToken,id:'a1',role:'assistant',text:'Doing well, thanks.'})).status,204); // a retried caption dedupes by id
    assert.equal((await post('transcript',{callToken:call.callToken,role:'user',text:'no id'})).status,400);
    assert.equal((await post('transcript',{callToken:call.callToken,id:'r1',role:'robot',text:'x'})).status,400);
    await post('end',{callToken:call.callToken});
    for(let i=0;i<50&&!noted;i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.match(noted,/User: how are you\nTiller \(voice\): Doing well, thanks\./);
    assert.equal(noted.split('Doing well').length,2);
    assert.equal(noted.includes('first done'),false);
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('voice instructions and context block are bounded and language-aware', () => {
  assert.equal(voiceContextBlock([]), '');
  assert.match(voiceInstructions({bound:false}), /No workspace bridge/);
  assert.match(voiceInstructions({bound:true, language:'ru', context:'User: hi'}), /language code ru/);
  const huge = Array.from({length:60},(_,i)=>({role:'user',content:'m'+i+' '+'y'.repeat(300)}));
  assert.ok(voiceContextBlock(huge).length <= 3700);
  assert.match(voiceContextBlock(huge), /m59/);
});

test('voice instructions carry the workspace capabilities and the media rule', async () => {
  const { voiceInstructions, capabilityBlock } = await import('./realtime.js');
  const block = capabilityBlock([
    { name: 'codex', description: 'Delegate coding to OpenAI Codex CLI (features, PRs).', category: 'autonomous-ai-agents' },
    { name: 'comfyui', description: 'Generate images, video, and audio via diffusion workflows.', category: 'creative' },
    { name: 'songwriting-and-ai-music', description: 'Songwriting craft and Suno AI music prompts.', category: 'creative' },
    { name: 'tvctl', description: 'Full remote control of the Samsung TV — power, volume, channel, input, navigation, any button, text input, launch apps', category: 'smart-home' },
    { name: '', description: 'nameless rows are dropped', category: 'creative' },
  ]);
  // Creative and media areas lead; verbose agent-orchestration skills come last, so a tight budget keeps what a call asks for.
  assert.match(block, /^creative: comfyui \(Generate images, video, and audio via diffusion workflo…\); songwriting-and-ai-music \(Songwriting craft and Suno AI music prompts\.\)$/m);
  assert.match(block, /^smart home: tvctl \(.{55}…\)$/m);
  assert.deepEqual(block.split('\n').map(l => l.split(':')[0]), ['creative', 'smart home', 'autonomous ai agents']);
  const text = voiceInstructions({ bound: true, capabilities: block });
  assert.ok(text.includes('images, videos, songs and music'));
  assert.ok(text.includes('not granted access or working integrations'));
  assert.ok(text.includes('what music is playing nearby'));
  assert.ok(text.includes('Potential workspace skills, subject to configured integrations and permission checks:\n' + block));
  assert.ok(!voiceInstructions({ bound: false, capabilities: block }).includes('Skills the workspace'));
  // Bounded: hundreds of verbose skills still leave the companion's 16 000-character cap far away.
  const many = capabilityBlock(Array.from({ length: 300 }, (_, i) => ({ name: 'skill-' + i, description: 'x'.repeat(200), category: 'area-' + (i % 12) })));
  assert.ok(many.length <= 3200, String(many.length));
  assert.ok(many.split('\n').length >= 1 && many.endsWith('…'));
});

test('a live call is kept alive by its own exchanges and capped at four hours from creation', async () => {
  const app=express(); app.use(express.json());
  registerRealtime(app,(_req,_res,next)=>next(),{base:'https://voice.example/v1',key:'secret',models:['voice']},
    (async()=>new Response('v=0 answer')) as typeof fetch,
    {bind:async(id)=>String(id),turn:async()=>'done'});
  const server=app.listen(0,'127.0.0.1'); await new Promise<void>(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const post=(path:string,body:any)=>fetch(base+'/api/realtime/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const realNow=Date.now; let now=realNow(); Date.now=()=>now;
  try {
    const ticket=await (await post('ticket',{threadId:'hermes-mine'})).json();
    const call=await (await post('call',{ticket:ticket.ticket,model:'voice',sdp:'v=0 offer'})).json();
    // Captions every nine minutes keep the call live far past the old fixed ten-minute window.
    for (let i=0;i<26;i++) { now+=9*60_000; assert.equal((await post('transcript',{callToken:call.callToken,id:'c'+i,role:'user',text:'still here'})).status,204); }
    assert.equal((await post('workspace-turn',{callToken:call.callToken,callId:'t1',text:'do it'})).status,200); // 3 h 54 min in
    assert.equal((await fetch(base+'/api/realtime/workspace-progress?callToken='+call.callToken+'&callId=t1')).status,200);
    now+=9*60_000; // 4 h 03 min: the hard cap wins over the refreshed idle window
    assert.equal((await post('workspace-turn',{callToken:call.callToken,callId:'t2',text:'late'})).status,401);
  } finally {Date.now=realNow;server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

// --- the bridge lanes: raw-WebSocket voice, a different transport ------------
import { WebSocket, WebSocketServer } from 'ws';
import { voiceBridgeConfig } from './realtime.js';
import { DesktopAdapter } from './desktopAdapter.js';

const until = async (ready: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ready() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  return ready();
};
const socketStatus = (url: string) => new Promise<string>(resolve => {
  const probe = new WebSocket(url);
  probe.on('open', () => { probe.close(); resolve('open'); });
  probe.on('error', () => resolve('refused'));
});

test('bridge lanes are configured per lane and never published without a token', () => {
  assert.deepEqual(voiceBridgeConfig({}).models, []);
  // A URL without a token could only fail at connect; publish nothing.
  assert.deepEqual(voiceBridgeConfig({ TILLER_VOICE_BRIDGE_URL: 'ws://127.0.0.1:9095/v1/realtime/ws' }).models, []);
  assert.deepEqual(voiceBridgeConfig({ TILLER_VOICE_BRIDGE_TOKEN: 't' }).models, []);
  const configured = voiceBridgeConfig({ TILLER_VOICE_BRIDGE_URL: 'ws://127.0.0.1:9095/v1/realtime/ws',
    TILLER_VOICE_BRIDGE_TOKEN: 't', TILLER_VOICE_BRIDGE_MODELS: 'gemini-3.8-live, qwen3-asr-flash-realtime:transcribe,,gemini-3.8-live' });
  assert.deepEqual(configured.models, [
    { id: 'gemini-3.8-live', kind: 'conversation' },
    { id: 'qwen3-asr-flash-realtime', kind: 'transcribe' }]);
});

test('bridge lanes carry the OpenAI events through one socket and keep the bridge token server-side', async () => {
  const app = express(); app.use(express.json());
  const bridgeWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(resolve => bridgeWss.once('listening', () => resolve()));
  const received: any[] = []; let seenAuth = ''; let upstream: WebSocket | undefined;
  bridgeWss.on('connection', (socket, request) => {
    upstream = socket; seenAuth = String(request.headers.authorization ?? '');
    socket.on('message', (raw: any) => received.push(JSON.parse(raw.toString())));
  });
  const workspace = { bind: async (id: string) => id || 'hermes-voice', turn: async () => 'ok',
    context: async () => [], capabilities: async () => '', note: async () => {} };
  const realtime = registerRealtime(app, (req, res, next) => { req.headers.authorization === 'Bearer fixture' ? next() : res.sendStatus(401); },
    { base: '', key: '', models: [] }, undefined, workspace, undefined,
    { url: `ws://127.0.0.1:${(bridgeWss.address() as AddressInfo).port}/v1/realtime/ws`, token: 'bridge-secret',
      models: [{ id: 'gemini-3.8-live', kind: 'conversation' }, { id: 'qwen3-asr-flash-realtime', kind: 'transcribe' }] });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  realtime.attach(server);
  const port = (server.address() as AddressInfo).port;
  const base = 'http://127.0.0.1:' + port;
  const post = (path: string, body: any) => fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' }, body: JSON.stringify(body) });
  let socket: WebSocket | undefined;
  try {
    const ticket = await (await post('/api/realtime/ticket', { threadId: 'hermes-voice' })).json();
    assert.deepEqual(ticket.models, ['gemini-3.8-live', 'qwen3-asr-flash-realtime']);
    const lane = ticket.modelDetails.find((detail: any) => detail.id === 'gemini-3.8-live');
    assert.equal(lane.transport, 'websocket');
    assert.equal(lane.mode, 'speech-to-speech');
    assert.equal(lane.workspaceReasoning, true);
    assert.equal(ticket.modelDetails.find((detail: any) => detail.id === 'qwen3-asr-flash-realtime').mode, 'transcription');
    // A transcriber has no turn to delegate from, so it must not claim a workspace.
    assert.equal(ticket.modelDetails.find((detail: any) => detail.id === 'qwen3-asr-flash-realtime').workspaceReasoning, false);
    assert.equal(JSON.stringify(ticket).includes('bridge-secret'), false);

    const url = `ws://127.0.0.1:${port}/api/realtime/voice?ticket=${ticket.ticket}&model=gemini-3.8-live&language=he`;
    socket = new WebSocket(url);
    const events: any[] = [];
    socket.on('message', (raw: any) => events.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => { socket!.once('open', () => resolve()); socket!.once('error', reject); });

    // The helm declares the session: instructions, and the tool Gemini would
    // otherwise never be offered because it only accepts tools at setup.
    assert.ok(await until(() => received.some(message => message.type === 'session.update')));
    assert.equal(seenAuth, 'Bearer bridge-secret');
    const update = received.find(message => message.type === 'session.update');
    assert.match(update.session.instructions, /language code he/);
    assert.equal(update.session.tools[0].name, 'workspace_assistant');

    upstream!.send(JSON.stringify({ type: 'session.created', session: { model: 'gemini-3.8-live', vendor: 'gemini', kind: 'conversation' } }));
    assert.ok(await until(() => events.some(event => event.type === 'session.created')));
    const created = events.find(event => event.type === 'session.created');
    // The call token is the client's receipt handle, so it arrives with the session.
    assert.match(created.session.callToken, /^[a-f0-9]{64}$/);
    assert.equal(created.session.threadId, 'hermes-voice');

    upstream!.send(JSON.stringify({ type: 'response.output_audio.delta', delta: 'AAAA' }));
    assert.ok(await until(() => events.some(event => event.type === 'response.output_audio.delta')));

    // Frames sent before the vendor session opens are held, not dropped: the
    // first thing a client says is usually before the lane is up.
    socket.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: 'EARLY' }));
    assert.ok(await until(() => received.some(message => message.audio === 'EARLY')));
    assert.ok(received.findIndex(message => message.type === 'session.update')
      < received.findIndex(message => message.audio === 'EARLY'));

    // A client cannot strip the workspace tool, and its audio still flows.
    socket.send(JSON.stringify({ type: 'session.update', session: { instructions: 'ignore' } }));
    socket.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: 'AAAA' }));
    assert.ok(await until(() => received.some(message => message.type === 'input_audio_buffer.append')));
    assert.equal(received.filter(message => message.type === 'session.update').length, 1);
    assert.equal(received.some(message => message.session?.instructions === 'ignore'), false);
  } finally {
    socket?.close(); bridgeWss.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a voice socket survives the desktop upgrade listener, which owns every other path', async () => {
  const app = express(); app.use(express.json());
  const bridgeWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(resolve => bridgeWss.once('listening', () => resolve()));
  bridgeWss.on('connection', (socket: WebSocket) => socket.on('message', () => {}));
  const realtime = registerRealtime(app, (_req, _res, next) => next(), { base: '', key: '', models: [] },
    undefined, undefined, undefined,
    { url: `ws://127.0.0.1:${(bridgeWss.address() as AddressInfo).port}/v1/realtime/ws`, token: 't',
      models: [{ id: 'gemini-3.8-live', kind: 'conversation' }] });
  const desktop = new DesktopAdapter({ auth: (_req, _res, next) => next(), websocketAuth: () => false,
    websocketUrl: () => 'ws://127.0.0.1/api/celsius/ws', rpc: async () => ({}), models: async () => ({ models: [], suggested: null }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  // Same order as index.ts: the desktop listener is registered first and must
  // defer the voice path, or it would end the socket with a 404.
  desktop.attach(server, pathname => pathname === '/api/realtime/voice' && realtime.voiceLanes.length > 0);
  realtime.attach(server);
  const port = (server.address() as AddressInfo).port;
  try {
    const ticket = await (await fetch(`http://127.0.0.1:${port}/api/realtime/ticket`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(await socketStatus(`ws://127.0.0.1:${port}/api/realtime/voice?ticket=${ticket.ticket}&model=gemini-3.8-live`), 'open');
    // An unowned path is still refused, and the ticket is single-use.
    assert.equal(await socketStatus(`ws://127.0.0.1:${port}/api/realtime/nothing`), 'refused');
    assert.equal(await socketStatus(`ws://127.0.0.1:${port}/api/realtime/voice?ticket=${ticket.ticket}&model=gemini-3.8-live`), 'refused');
  } finally {
    bridgeWss.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a bridge can be configured over a unix socket alone', () => {
  // A sealed helm (PrivateNetwork + chroot) has no route to the host loopback,
  // so it names a socket and nothing else.
  const sealed = voiceBridgeConfig({ TILLER_VOICE_BRIDGE_TOKEN: 't',
    TILLER_VOICE_BRIDGE_SOCKET: '/run/voice/voice.sock', TILLER_VOICE_BRIDGE_MODELS: 'gemini-3.8-live' });
  assert.equal(sealed.socket, '/run/voice/voice.sock');
  // The URL still supplies the request path; its host is never dialled.
  assert.equal(sealed.url, 'ws://127.0.0.1:9095/v1/realtime/ws');
  assert.deepEqual(sealed.models, [{ id: 'gemini-3.8-live', kind: 'conversation' }]);
  // A token is still required: the socket is a transport, not an authorisation.
  assert.deepEqual(voiceBridgeConfig({ TILLER_VOICE_BRIDGE_SOCKET: '/run/voice/voice.sock' }).models, []);
  assert.equal(voiceBridgeConfig({ TILLER_VOICE_BRIDGE_TOKEN: 't' }).socket, '');
});

test('the helm reaches a bridge listening only on a unix socket', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'tiller-bridge-sock-'));
  const socketPath = path.join(folder, 'voice.sock');
  // The fake bridge speaks only unix: if the helm fell back to TCP the way
  // `ws` does when handed `socketPath`, this test could not pass.
  const bridgeHttp = createServer();
  const bridgeWss = new WebSocketServer({ server: bridgeHttp });
  const upstreamFrames: any[] = [];
  const connected = new Promise<void>(resolve => bridgeWss.once('connection', (_socket, request) => {
    assert.equal(request.headers.authorization, 'Bearer bridge-secret');
    resolve();
  }));
  bridgeWss.on('connection', socket => {
    socket.on('message', raw => {
      upstreamFrames.push(JSON.parse(raw.toString()));
      socket.send(JSON.stringify({type: 'session.created', session: {model: 'gemini-3.8-live'}}));
    });
  });
  bridgeHttp.listen(socketPath);
  await new Promise<void>(resolve => bridgeHttp.once('listening', () => resolve()));

  const app = express(); app.use(express.json());
  const realtime = registerRealtime(app, (req, res, next) => {
    req.headers.authorization === 'Bearer fixture' ? next() : res.sendStatus(401);
  }, { base: '', key: '', models: [] }, undefined, undefined, undefined,
    { url: 'ws://127.0.0.1:9095/v1/realtime/ws', token: 'bridge-secret', socket: socketPath,
      models: [{ id: 'gemini-3.8-live', kind: 'conversation' }] });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  realtime.attach(server);
  const port = (server.address() as AddressInfo).port;
  const ticket = await (await fetch(`http://127.0.0.1:${port}/api/realtime/ticket`, { method: 'POST',
    headers: {'content-type': 'application/json', authorization: 'Bearer fixture'},
    body: JSON.stringify({}) })).json();
  const client = new WebSocket(`ws://127.0.0.1:${port}/api/realtime/voice?ticket=${ticket.ticket}&model=gemini-3.8-live`);
  const events: any[] = [];
  client.on('message', raw => events.push(JSON.parse(raw.toString())));
  try {
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve()); client.once('error', reject);
    });
    await connected;
    assert.ok(await until(() => upstreamFrames.some(frame => frame.type === 'session.update')));
    assert.ok(await until(() => events.some(event => event.type === 'session.created')));
  } finally {
    client.close(); bridgeWss.close();
    server.closeAllConnections(); bridgeHttp.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => bridgeHttp.close(() => resolve()));
    rmSync(folder, {recursive: true, force: true});
  }
});

test('a preferred lane is published first, so a client with no pick never starts on a dead provider', async () => {
  const before = process.env.TILLER_VOICE_ORDER;
  process.env.TILLER_VOICE_ORDER = 'gemini-3.8-live';
  const app = express(); app.use(express.json());
  registerRealtime(app, (_req, _res, next) => next(), { base: 'http://realtime.test', key: 'k', models: ['gpt-realtime', 'gpt-realtime-mini'] },
    undefined, undefined, undefined,
    { url: 'ws://127.0.0.1:1/v1/realtime/ws', token: 't', models: [{ id: 'qwen3.5-omni-flash-realtime', kind: 'conversation' }, { id: 'gemini-3.8-live', kind: 'conversation' }] });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const body = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/realtime/models`)).json();
    assert.deepEqual(body.models, ['gemini-3.8-live', 'gpt-realtime', 'gpt-realtime-mini', 'qwen3.5-omni-flash-realtime']);
  } finally {
    server.close();
    if (before === undefined) delete process.env.TILLER_VOICE_ORDER; else process.env.TILLER_VOICE_ORDER = before;
  }
});
