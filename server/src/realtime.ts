import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import net from 'node:net';
import type { Express, RequestHandler } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import type { VoiceJournal, VoiceExchange } from './voiceJournal.js';

/** Independent speech-to-speech route. Never borrow chat/image credentials. */
export function realtimeConfig(env = process.env) {
  const base = env.TILLER_REALTIME_URL || 'https://api.openai.com/v1';
  const key = env.TILLER_REALTIME_KEY || '';
  const models = [...new Set((env.TILLER_REALTIME_MODELS || '').split(',').map(x => x.trim()).filter(Boolean))];
  let local = false;
  try { const url = new URL(base); local = url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port && !url.username && !url.password; } catch {}
  return { base, key, models: key && (base.startsWith('https://') || local) ? models : [] };
}
/**
 * Lanes the WebRTC provider cannot serve: Gemini Live and the Qwen-Omni /
 * ElevenLabs families speak raw WebSocket + PCM through the bridge instead.
 * They are a different transport, so they are described separately and never
 * mixed into the WebRTC model list.
 */
export type BridgeLane = { id: string; kind: string };
export type BridgeConfig = { url: string; token: string; models: BridgeLane[]; socket?: string };
/** `id[:kind]` per lane; the kind defaults to a speech-to-speech assistant. */
export function voiceBridgeConfig(env = process.env): BridgeConfig {
  const socket = env.TILLER_VOICE_BRIDGE_SOCKET || '';
  // With a socket the URL supplies the request path only — the host is never
  // dialled — so a default keeps the environment down to what really differs.
  const url = env.TILLER_VOICE_BRIDGE_URL || (socket ? 'ws://127.0.0.1:9095/v1/realtime/ws' : '');
  const token = env.TILLER_VOICE_BRIDGE_TOKEN || '';
  const models = [...new Set((env.TILLER_VOICE_BRIDGE_MODELS || '').split(',').map(x => x.trim()).filter(Boolean))]
    .map((entry) => {
      const at = entry.indexOf(':');
      const id = (at === -1 ? entry : entry.slice(0, at)).trim();
      return { id, kind: (at === -1 ? '' : entry.slice(at + 1).trim()) || 'conversation' };
    })
    .filter(lane => lane.id);
  // Without somewhere to connect and a token every lane could only fail at
  // open; publish none.
  return { url, token, socket, models: (url || socket) && token ? models : [] };
}
const BRIDGE_MODES: Record<string, string> = {
  conversation: 'speech-to-speech', translate: 'translation',
  transcribe: 'transcription', tts: 'text-to-speech' };
/** A voice frame is PCM audio or a JSON event; 256 KB is ~8 s of 16 kHz PCM16. */
const VOICE_FRAME_LIMIT = 256 * 1024;

export class VoiceTickets {
  private tickets = new Map<string, number>();
  constructor(private now = Date.now) {}
  issue() {
    for (const [id, expires] of this.tickets) if (expires <= this.now()) this.tickets.delete(id);
    if (this.tickets.size >= 20) throw new Error('Too many pending voice sessions');
    const id = randomBytes(32).toString('hex');
    this.tickets.set(id, this.now() + 60_000); return id;
  }
  consume(id: unknown) {
    if (typeof id !== 'string') return false;
    const expiry = this.tickets.get(id); this.tickets.delete(id);
    return expiry !== undefined && expiry > this.now();
  }
}

export type VoiceContextMessage = { role: string; content: string };
export type WorkspaceVoice = {
  bind(threadId: unknown): Promise<string>;
  turn(threadId: string, text: string, onProgress?: (text: string) => void): Promise<string>;
  /** Recent exchanges, oldest first; optional — a bridge without it yields a context-free voice. */
  context?(threadId: string): Promise<VoiceContextMessage[]>;
  /** File a call's direct spoken exchanges into the thread after the call. */
  note?(threadId: string, text: string): Promise<void>;
  /** What the assistant can do, as a compact skills-by-area block for the voice instructions. */
  capabilities?(): Promise<string>;
};

const LANGUAGES = ['auto','he','ru','en','ar','es','fr','de','it','pt','uk'];
const CONTEXT_CHARS = 3600;
const MESSAGE_CHARS = 420;

/** The seeded context block: newest exchanges, each clipped, total bounded. */
export function voiceContextBlock(messages: VoiceContextMessage[]): string {
  const lines: string[] = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const text = String(m.content ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const line = (m.role === 'user' ? 'User: ' : 'Assistant: ') + (text.length > MESSAGE_CHARS ? text.slice(0, MESSAGE_CHARS - 1) + '…' : text);
    if (total + line.length > CONTEXT_CHARS) break;
    lines.unshift(line); total += line.length + 1;
  }
  return lines.join('\n');
}

const CAPABILITY_CHARS = 3200;
const CAPABILITY_DESCRIPTION_CHARS = 56;
/** Areas a voice call asks about most come first; anything else follows in catalogue order. */
const CAPABILITY_AREA_ORDER = ['creative', 'media', 'smart home', 'productivity', 'research', 'shopping', 'social media', 'email', 'note taking', 'software development', 'devops', 'mlops', 'github', 'autonomous ai agents'];
export type VoiceSkill = { name: string; description: string; category: string };

/**
 * The assistant's skills grouped by area, one line per area, every description
 * clipped and the whole block bounded: enough for the voice model to know what
 * it can delegate ("make a video", "what song is this", "cast it to the TV")
 * instead of apologising that it is only a voice.
 */
export function capabilityBlock(skills: VoiceSkill[]): string {
  const areas = new Map<string, string[]>();
  for (const skill of skills) {
    const name = String(skill?.name ?? '').trim();
    if (!name) continue;
    const description = String(skill.description ?? '').replace(/\s+/g, ' ').trim();
    const clipped = description.length > CAPABILITY_DESCRIPTION_CHARS ? description.slice(0, CAPABILITY_DESCRIPTION_CHARS - 1) + '…' : description;
    const area = String(skill.category || 'other').replace(/[-_]+/g, ' ').trim() || 'other';
    if (!areas.has(area)) areas.set(area, []);
    areas.get(area)!.push(clipped ? `${name} (${clipped})` : name);
  }
  const rank = (area: string) => { const i = CAPABILITY_AREA_ORDER.indexOf(area); return i === -1 ? CAPABILITY_AREA_ORDER.length : i; };
  const ordered = [...areas.entries()].sort((a, b) => rank(a[0]) - rank(b[0]));
  const lines: string[] = [];
  let total = 0;
  for (const [area, entries] of ordered) {
    const line = `${area}: ${entries.join('; ')}`;
    if (total + line.length > CAPABILITY_CHARS) {
      const room = CAPABILITY_CHARS - total;
      if (room > 40) lines.push(line.slice(0, room - 1) + '…');
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * The voice model holds the conversation itself and delegates only what needs
 * the workspace. The previous prompt forced a full agent run for every
 * utterance ("hi" included) and forbade the voice from saying anything in the
 * meantime, which is why calls felt dead.
 */
export function voiceInstructions(opts: { bound: boolean; language?: string; context?: string; capabilities?: string }): string {
  const parts: string[] = [];
  if (opts.bound) {
    parts.push(
      'You are Tiller, speaking with the user on a live voice call. You are the voice of their own assistant workspace, which keeps their conversation history, memory and tools.',
      'Talk like a person on a call: warm, direct, one or two sentences unless the user asks for detail. No lists, no markdown, no reading of links or code; describe them instead.',
      'Answer yourself when the user greets you, chats, asks a follow-up about what was just said, or asks something general you can answer confidently from the conversation below or common knowledge.',
      'Call workspace_assistant when the request needs an action, a tool, a device, a file, the web, scheduling or reminders, saved memory or personal facts, anything about the user\'s data, or anything you are not sure about. Pass the complete request in the user\'s words plus any needed context from this call.',
      'For requests involving images, videos, songs and music, documents, code, web, files, devices, messages, calendars or reminders, ask workspace_assistant to check the available tools and permissions. A skill catalogue describes potential workflows, not granted access or working integrations. Never promise an unavailable feature or claim access to another workspace. Explain when setup or a grant is required.',
      'If asked what music is playing nearby, listen and name it if you recognise it; otherwise pass what you caught (lyrics, style, language) to workspace_assistant.',
      'Before calling it, say one short acknowledgement in the user\'s language, like "one moment" or "let me check". While it works you may be asked to give a brief progress note; keep it to one sentence and do not invent results.',
      'When its result arrives, speak the substance faithfully and briefly. Never claim an action happened without the result saying so. If it says the assistant needs clarification or approval, tell the user to look at the chat.',
    );
    if (opts.capabilities) parts.push('Potential workspace skills, subject to configured integrations and permission checks:\n' + opts.capabilities);
    if (opts.context) parts.push('Recent conversation in this workspace, oldest first:\n' + opts.context);
  } else {
    parts.push('You are Tiller Voice. Be concise. No workspace bridge is configured.');
  }
  parts.push(opts.language && opts.language !== 'auto'
    ? 'Speak in language code ' + opts.language + ' unless the user clearly switches.'
    : 'Respond in the language the user speaks, and switch when they switch.');
  return parts.join('\n');
}

type Exchange = { id?:string; role: 'user' | 'assistant'; text: string; direct: boolean };
type TurnEntry = { text: string; output?: string; failed?: boolean; done: boolean; progress: string[]; promise?: Promise<string> };
type Call = { threadId: string; created: number; expires: number; ended?:boolean; chain: Promise<unknown>; results: Map<string, TurnEntry>; exchanges: Exchange[] };
/** A call stays live while it keeps exchanging; the hard cap bounds a leaked token. */
const CALL_IDLE_MS = 600_000, CALL_MAX_MS = 4 * 3_600_000;
/** The single tool the voice model may call. Both transports declare it. */
const WORKSPACE_TOOL = { type: 'function', name: 'workspace_assistant',
  description: 'Ask the user\u2019s workspace assistant: actions and tools, generating images, video, songs and music, documents and code, web search, files and photos, devices and the TV, messages, schedules, memory and personal facts. It owns history and tools.',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } };

export function registerRealtime(app: Express, auth: RequestHandler, config = realtimeConfig(), fetcher = fetch, workspace?: WorkspaceVoice, journal?: VoiceJournal, bridge: BridgeConfig = { url: '', token: '', models: [] }) {
  const tickets = new VoiceTickets();
  const bindings = new Map<string, {threadId: string; expires: number}>();
  const calls = new Map<string, Call>();
  const sweep = () => {
    for (const [id,b] of bindings) if (b.expires <= Date.now()) bindings.delete(id);
    for (const [id,c] of calls) if (c.expires <= Date.now()) calls.delete(id);
  };
  let pending = 0;
  // Observation is signaling only, never mislabeled as an end-to-end audio test.
  const health = new Map<string, {status: 'connected' | 'failed'; checkedAt: number; httpStatus?: number}>();
  const laneLabel = (id: string) => (id.split('/').at(-1) || id).replace(/^gpt-/, 'GPT ').replace(/-/g, ' ');
  const modelDetails = () => [
    ...config.models.map(id => ({id, label: laneLabel(id),
      transport: 'webrtc', mode: 'speech-to-speech', interruption: 'server-vad', captions: true,
      workspaceReasoning: !!workspace, health: health.get(id) || {status: 'untested'}, evidence: 'signaling'})),
    ...bridge.models.map(lane => ({id: lane.id, label: laneLabel(lane.id),
      transport: 'websocket', mode: BRIDGE_MODES[lane.kind] || 'speech-to-speech', kind: lane.kind,
      interruption: 'server-vad', captions: true,
      // Only a conversational lane can hold a workspace conversation; a
      // translator or a transcriber has no turn to delegate from.
      workspaceReasoning: !!workspace && lane.kind === 'conversation',
      health: health.get(lane.id) || {status: 'untested'}, evidence: 'signaling'}))];
  // Preferred lanes first (TILLER_VOICE_ORDER), lanes seen failing in the last 15 min last: a
  // client with no pick starts on the first entry, and an exhausted provider listed first cost
  // ~7 s per dead lane before voice worked. A failure ages out, so a recovered lane returns.
  const preferred = (process.env.TILLER_VOICE_ORDER ?? '').split(',').map(id => id.trim()).filter(Boolean);
  const recentlyFailed = (id: string) => { const h = health.get(id); return h?.status === 'failed' && Date.now() - h.checkedAt < 15 * 60_000; };
  const published = () => {
    const all = [...config.models, ...bridge.models.map(lane => lane.id)];
    const rank = (id: string) => (recentlyFailed(id) ? 1000 : 0) + (preferred.includes(id) ? preferred.indexOf(id) : preferred.length);
    return all.map((id, index) => ({ id, index })).sort((a, b) => rank(a.id) - rank(b.id) || a.index - b.index).map(row => row.id);
  };
  const callOf = (token: unknown): Call | undefined => {
    const call=typeof token==='string'?calls.get(token):undefined;
    return call && !call.ended && call.expires>Date.now()?call:undefined;
  };
  const touch = (call: Call) => { call.expires = Math.min(Date.now()+CALL_IDLE_MS, call.created+CALL_MAX_MS); };
  // Recovery only grants receipt writes, NEVER workspace turns. An opaque call
  // token can finish its own journal for 24h after a restart or audio expiry.
  const receiptCall = (token: unknown): Call | undefined => {
    if(typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token))return;
    const live=calls.get(token);
    if(live)return live;
    const row=journal?.read(token);
    if(!row || Date.now()-row.at > 86_400_000)return;
    return {threadId:row.threadId, created:row.at, expires:0, ended:row.ended, chain:Promise.resolve(), results:new Map(), exchanges:row.exchanges.map(e=>({...e,direct:true}))};
  };
  const fileExchange = (token:string,call:Call,body:any) => {
    const {role,text}=body ?? {};
    if ((role!=='user'&&role!=='assistant')||typeof text!=='string'||!text.trim()||text.length>8000) throw Error('Invalid transcript entry');
    const id=body.id ?? randomBytes(16).toString('hex');
    if(typeof id!=='string'||! /^[a-zA-Z0-9_:-]{1,160}$/.test(id)) throw Error('Invalid exchange ID');
    const entry:VoiceExchange={id,role,text:text.trim()};
    const previous=call.exchanges.find(e=>e.id===id);
    if(previous) { if(previous.role!==role||previous.text!==entry.text)throw Error('Exchange ID reused'); return; }
    if(call.exchanges.length>=400)throw Error('Voice history limit reached');
    journal?.append(token,entry);
    call.exchanges.push({...entry,direct:true});
  };
  app.get('/api/realtime/history',auth,async(req,res)=>{
    res.set('Cache-Control','no-store');
    try {
      if(typeof req.query.threadId!=='string'||!workspace) {res.sendStatus(400);return;}
      const threadId=await workspace.bind(req.query.threadId);
      if(req.query.id !== undefined) {
        const call=typeof req.query.id==='string' ? journal?.detail(threadId,req.query.id) : undefined;
        if(!call){res.sendStatus(404);return;}
        if(req.query.export === '1') {
          res.set('Content-Disposition','attachment; filename="tiller-voice-'+call.id.slice(0,12)+'.json"');
        }
        res.json({call});return;
      }
      if(req.query.after !== undefined && (typeof req.query.after!=='string' || !/^[a-f0-9]{64}$/.test(req.query.after))) {res.sendStatus(400);return;}
      res.json(journal?.page(threadId,req.query.after as string|undefined) ?? {calls:[],nextCursor:null});
    } catch {res.status(404).json({error:'Conversation unavailable'});}
  });
  const failure = 'The workspace request could not complete here. Check this conversation in chat before retrying.';

  app.get('/api/realtime/models', auth, (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ models: published(), available: published().length > 0,
      modelDetails: modelDetails(),
      workspaceConnected: !!workspace,
      note: published().length ? (workspace ? 'Voice holds the conversation itself and uses this workspace’s Hermes for actions, memory and tools.' : 'Dedicated speech-to-speech models; no workspace bridge configured.') : 'Realtime needs a configured audio provider. Microphone dictation in chat remains available.' });
  });
  app.post('/api/realtime/ticket', auth, async (req, res) => {
    if (!published().length) { res.status(503).json({ error: 'No realtime audio provider is configured.' }); return; }
    try {
      sweep();
      if (bindings.size >= 20 || calls.size >= 10) { res.status(429).json({error:'Too many voice sessions.'}); return; }
      const threadId = workspace ? await workspace.bind(req.body?.threadId) : undefined;
      const ticket = tickets.issue();
      if (threadId) bindings.set(ticket, {threadId, expires: Date.now()+60_000});
      res.set('Cache-Control', 'no-store').json({ ticket, models: published(), modelDetails: modelDetails(), threadId, workspaceConnected: !!workspace });
    } catch { res.status(400).json({ error: 'Could not open voice in this conversation. Choose a workspace Hermes chat.' }); }
  });
  // A call token is restricted to ONE server-bound workspace conversation. It
  // cannot choose a thread, model, tool, credential or another workspace.
  // Turns are serialized per call: a second request waits for the first
  // (the voice already acknowledged it) instead of failing.
  app.post('/api/realtime/workspace-turn', async (req,res) => {
    sweep();res.set('Cache-Control','no-store');
    const call = callOf(req.body?.callToken);
    if (!call || !workspace) { res.status(401).json({error:'Voice session expired.'}); return; }
    const {text, callId} = req.body;
    if (typeof text !== 'string' || !text.trim() || text.length > 8000 || typeof callId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(callId)) { res.status(400).json({error:'Invalid voice request.'}); return; }
    touch(call);
    let entry = call.results.get(callId);
    if (entry && entry.text !== text) { res.status(409).json({error:'Voice request ID reused.'}); return; }
    if (!entry) {
      if (call.results.size >= 50) { res.status(429).json({error:'Workspace voice is at its session limit.'}); return; }
      const fresh: TurnEntry = { text, done: false, progress: [] };
      entry = fresh;
      call.results.set(callId, fresh);
      call.exchanges.push({ role: 'user', text: text.slice(0, 4000), direct: false });
      const run = call.chain.catch(() => {}).then(() => workspace.turn(call.threadId, text, (note) => {
        if (fresh.progress.length < 24) fresh.progress.push(note.slice(0, 2000));
      }));
      fresh.promise = run.then(
        (output) => { fresh.output = output; fresh.done = true; call.exchanges.push({ role: 'assistant', text: output.slice(0, 4000), direct: false }); return output; },
        () => { fresh.output = failure; fresh.failed = true; fresh.done = true; return failure; });
      call.chain = fresh.promise;
    }
    const output = await entry.promise!;
    if (entry.failed) res.status(502).json({error: output});
    else res.json({output});
  });
  /** Commentary the agent produced so far for a pending turn, so the voice can narrate a long run. */
  app.get('/api/realtime/workspace-progress', (req,res) => {
    res.set('Cache-Control','no-store');
    const call = callOf(req.query.callToken);
    const callId = typeof req.query.callId === 'string' ? req.query.callId : '';
    const entry = call?.results.get(callId);
    if (!call || !entry) { res.status(401).json({error:'Voice session expired.'}); return; }
    touch(call);
    res.json({ progress: entry.progress, done: entry.done });
  });
  /** Final captions of exchanges the voice handled itself; filed into the thread when the call ends. */
  app.post('/api/realtime/transcript', (req,res) => {
    res.set('Cache-Control','no-store');
    const call = receiptCall(req.body?.callToken);
    if (!call) { res.status(401).json({error:'Voice session expired.'}); return; }
    const { id, role, text } = req.body ?? {};
    // The client's own id is what lets a retried caption dedupe instead of duplicating.
    if (typeof id !== 'string' || (role !== 'user' && role !== 'assistant') || typeof text !== 'string' || !text.trim() || text.length > 8000) { res.status(400).json({error:'Invalid transcript entry.'}); return; }
    try { fileExchange(req.body.callToken,call,req.body); }
    catch {res.status(409).json({error:'Transcript not saved; retry.'});return;}
    if (!call.ended && calls.has(req.body.callToken)) touch(call);
    res.status(204).end();
  });
  app.post('/api/realtime/end', (req,res) => {
    const call = receiptCall(req.body?.callToken);
    if (!call) { res.status(401).json({error:'Voice receipt unavailable.'}); return; }
    if (call) {
      try {
        const exchanges=req.body.exchanges;
        if(exchanges!==undefined) {
          if(!Array.isArray(exchanges)||exchanges.length>400)throw Error('Invalid transcript');
          for(const entry of exchanges)fileExchange(req.body.callToken,call,entry);
        }
        journal?.end(req.body.callToken);
      } catch {res.status(409).json({error:'Call history not finalized; retry End.'});return;}
      if(call.ended) {res.set('Cache-Control','no-store').json({ended:true});return;}
      call.ended=true; call.expires=Date.now()+30_000;
      // Only direct exchanges are missing from the thread; a call that was all
      // delegation is already in the agent's history. A call recovered from its
      // receipt after a restart or audio expiry files them the same way.
      const direct = call.exchanges.filter(e => e.direct);
      if (workspace?.note && direct.length) {
        const lines = direct.map(e => (e.role === 'user' ? 'User: ' : 'Tiller (voice): ') + e.text);
        const note = 'Voice call ended. These exchanges were spoken directly by the voice interface and are not yet in this conversation; keep them as history and reply with one short line acknowledging the call.\n\n' + lines.join('\n').slice(0, 12000);
        // Counts only: never the spoken text.
        console.log(`[voice] ${call.threadId}: filing ${direct.length} direct exchange(s) after the call`);
        void call.chain.catch(() => {}).then(() => workspace.note!(call.threadId, note))
          .catch((error) => console.log(`[voice] ${call.threadId}: call note not filed: ${(error as Error).message}`));
      } else {
        console.log(`[voice] ${call.threadId}: call ended, ${call.results.size} workspace turn(s), ${direct.length} direct exchange(s)`);
      }
    }
    res.set('Cache-Control','no-store').json({ended:true});
  });
  // One-use, 60-second ticket creates ONE call, bound to one workspace thread.
  app.post('/api/realtime/call', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!tickets.consume(req.body?.ticket)) { res.status(401).json({ error: 'Voice link expired. Open realtime voice again from Tiller.' }); return; }
    const binding = bindings.get(req.body.ticket);bindings.delete(req.body.ticket);
    if (workspace && (!binding || binding.expires <= Date.now())) { res.status(401).json({error:'Workspace voice link expired.'}); return; }
    const { model, sdp, language } = req.body;
    if (!config.models.includes(model) || typeof sdp !== 'string' || !sdp.startsWith('v=0') || sdp.length > 64_000 ||
        (language !== undefined && !LANGUAGES.includes(language))) {
      res.status(400).json({ error: 'Invalid voice model, language or SDP offer.' }); return; }
    if (pending >= 2) { res.status(429).json({ error: 'Voice connections are busy.' }); return; }
    pending++;
    try {
      let context = '', capabilities = '';
      if (binding && workspace?.context) {
        try { context = voiceContextBlock(await workspace.context(binding.threadId)); } catch { context = ''; }
      }
      if (binding && workspace?.capabilities) {
        try { capabilities = await workspace.capabilities(); } catch { capabilities = ''; }
      }
      const form = new FormData(); form.set('sdp', sdp);
      form.set('session', JSON.stringify({ type: 'realtime', model,
        instructions: voiceInstructions({ bound: !!binding, language, context, capabilities }),
        ...(binding ? {tools:[WORKSPACE_TOOL],tool_choice:'auto'} : {}),
        audio: { input: { transcription: { model: 'gpt-4o-mini-transcribe', ...(language && language !== 'auto' ? {language} : {}) },
          turn_detection: { type: 'server_vad', create_response: true, interrupt_response: true } }, output: { voice: 'marin' } } }));
      const upstream = await fetcher((config.base.endsWith('/') ? config.base.slice(0, -1) : config.base) + '/realtime/calls', { method: 'POST',
        redirect: 'error', headers: { authorization: 'Bearer ' + config.key }, body: form, signal: AbortSignal.timeout(25_000) });
      if (!upstream.ok) {
        let status = upstream.status;
        // Only propagate a numeric error status from our configured companion.
        try { const detail = await upstream.json(); if (Number.isInteger(detail.upstreamStatus) && detail.upstreamStatus >= 400 && detail.upstreamStatus <= 599) status = detail.upstreamStatus; } catch {}
        health.set(model, {status:'failed', checkedAt:Date.now(), httpStatus:status});
        res.status(502).json({ error: 'Realtime provider rejected ' + model + ' (HTTP ' + status + '). No other model was substituted.' }); return;
      }
      const answer = await upstream.text();
      if (!answer.startsWith('v=0') || answer.length > 64_000) throw new Error('Invalid SDP');
      health.set(model, {status:'connected', checkedAt:Date.now()});
      const callToken = binding ? randomBytes(32).toString('hex') : undefined;
      if (binding && callToken) {
        journal?.create(callToken,binding.threadId);
        calls.set(callToken,{threadId:binding.threadId,created:Date.now(),expires:Date.now()+CALL_IDLE_MS,chain:Promise.resolve(),results:new Map(),exchanges:[]});
      }
      res.json({ sdp: answer, callToken, threadId: binding?.threadId });
    } catch { health.set(model, {status:'failed', checkedAt:Date.now()}); res.status(502).json({ error: 'Realtime audio connection failed.' }); }
    finally { pending--; }
  });

  /**
   * The bridge lanes' transport. One WebSocket carrying the SAME OpenAI event
   * vocabulary the WebRTC data channel does, so a client keeps its event
   * reducer, its captions and its tool loop; only the microphone and the
   * audio playout differ. The bridge's bearer never leaves the server -- the
   * client authenticates with a one-use ticket, exactly as it does for WebRTC.
   */
  const sessionFor = (lane: BridgeLane, binding: { threadId: string } | undefined, language: string, context: string, capabilities: string) => ({
    instructions: voiceInstructions({ bound: !!binding, language, context, capabilities }),
    ...(binding ? { tools: [WORKSPACE_TOOL], tool_choice: 'auto' } : {}),
    // A translation lane takes its target here; without one it has nothing to translate to.
    ...(lane.kind === 'translate' ? { translation: { language: language === 'auto' ? 'en' : language } } : {}),
    ...(lane.kind === 'tts' ? { voice: 'Cherry' } : {}),
  });

  const openBridge = async (client: WebSocket, lane: BridgeLane, binding: { threadId: string } | undefined, language: string) => {
    pending++;
    let settled = false;
    const finish = () => { if (!settled) { settled = true; pending--; } };
    let upstream: WebSocket | undefined;
    // The client can hang up during the workspace awaits below, before there is
    // an upstream to close -- so record it and close the vendor session as soon
    // as it opens. Without this the call leaks a live vendor socket that holds
    // a session until the provider times it out.
    let clientGone = false;
    // Reading the workspace context and opening the vendor session both take
    // longer than the client's own socket, and a client speaks as soon as it
    // is connected. Frames arriving first are held: dropping them is
    // indistinguishable from the model not having heard.
    const queued: string[] = [];
    // The client's listener is attached before any await, so nothing it sends
    // can land in a window where no listener exists yet.
    client.on('message', (raw: any) => {
      let text: string;
      try { text = raw.toString(); } catch { return; }
      // Instructions and tools are the server's to declare; a client
      // session.update would silently strip the workspace tool.
      try { if (JSON.parse(text)?.type === 'session.update') return; } catch {}
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(text);
      // Bounded: a client that floods a lane that never opens is cut off, not buffered.
      else if (queued.length < 512) queued.push(text);
    });
    client.on('close', () => { clientGone = true; finish(); try { upstream?.close(); } catch {} });
    client.on('error', () => { clientGone = true; finish(); try { upstream?.close(); } catch {} });
    try {
      let context = '', capabilities = '';
      if (binding && workspace?.context) { try { context = voiceContextBlock(await workspace.context(binding.threadId)); } catch { context = ''; } }
      if (binding && workspace?.capabilities) { try { capabilities = await workspace.capabilities(); } catch { capabilities = ''; } }
      const url = bridge.url + (bridge.url.includes('?') ? '&' : '?') + 'model=' + encodeURIComponent(lane.id);
      // A sealed helm has no route to this loopback at all; it reaches the
      // bridge through a socket bound into its own namespace. `ws` ignores
      // `socketPath`, so the connection has to be overridden outright.
      const unixSocket = bridge.socket;
      upstream = new WebSocket(url, {
        headers: { authorization: 'Bearer ' + bridge.token }, maxPayload: VOICE_FRAME_LIMIT,
        ...(unixSocket ? { createConnection: () => net.connect({ path: unixSocket }) } : {}),
      });
      // The client gave up while the workspace context was being read: this
      // vendor session has no listener left, so end it rather than opening it.
      if (clientGone) { try { upstream.close(); } catch {} return; }
      let callToken: string | undefined;
      // A lane that never opens must not hold a voice slot open forever.
      const opening = setTimeout(() => { if (upstream?.readyState !== WebSocket.OPEN) { health.set(lane.id, {status:'failed', checkedAt:Date.now()}); try { upstream?.terminate(); } catch {} } }, 15_000);
      const shut = (code: number, reason: string) => {
        clearTimeout(opening);
        try { upstream?.close(); } catch {}
        try { if (client.readyState === WebSocket.OPEN) client.close(code, reason); } catch {}
      };
      upstream.on('open', () => {
        clearTimeout(opening);
        if (binding) {
          callToken = randomBytes(32).toString('hex');
          // A throw inside this socket listener is an uncaught exception: it
          // ended the helm and every other call with it. A receipt that cannot
          // be written (full disk) costs this call its saved transcript only.
          try { journal?.create(callToken, binding.threadId); }
          catch (error) { console.error(`[voice] ${binding.threadId}: call receipt not created: ${(error as Error).message}`); }
          calls.set(callToken, { threadId: binding.threadId, created: Date.now(), expires: Date.now() + CALL_IDLE_MS, chain: Promise.resolve(), results: new Map(), exchanges: [] });
        }
        // The session is ours to declare: the client must not be able to drop
        // the workspace tool, and Gemini only accepts tools at setup.
        upstream!.send(JSON.stringify({ type: 'session.update', session: sessionFor(lane, binding, language, context, capabilities) }));
        for (const frame of queued.splice(0)) upstream!.send(frame);
      });
      upstream.on('message', (raw: any) => {
        let text: string;
        try { text = raw.toString(); } catch { return; }
        if (text.length > VOICE_FRAME_LIMIT) return;
        try {
          const event = JSON.parse(text);
          if (event?.type === 'session.created' && typeof event.session === 'object') {
            // The call token is the client's receipt handle for captions and
            // for ending the call, so it must arrive with the session.
            event.session = { ...event.session, callToken, threadId: binding?.threadId };
            text = JSON.stringify(event);
          }
        } catch { /* the bridge speaks JSON; anything else is not ours to rewrite */ }
        health.set(lane.id, {status:'connected', checkedAt:Date.now()});
        if (client.readyState === WebSocket.OPEN) client.send(text);
      });
      upstream.on('error', (error: Error) => {
        // Without this a failed lane is indistinguishable from a silent model.
        console.log(`[voice] ${lane.id}: bridge connection failed: ${error?.message || error}`);
        health.set(lane.id, {status:'failed', checkedAt:Date.now()}); shut(1011, 'Voice provider unreachable.');
      });
      upstream.on('close', () => { finish(); try { if (client.readyState === WebSocket.OPEN) client.close(1000, 'Voice session ended.'); } catch {} });
    } catch { finish(); try { upstream?.close(); } catch {} health.set(lane.id, {status:'failed', checkedAt:Date.now()}); try { client.close(1011, 'Voice provider unreachable.'); } catch {} }
  };

  const attach = (server: Server): void => {
    if (!bridge.models.length) return;
    const wss = new WebSocketServer({ noServer: true, maxPayload: VOICE_FRAME_LIMIT });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/api/realtime/voice') return;  // another route owns this upgrade
      const refuse = (line: string) => socket.end('HTTP/1.1 ' + line + '\r\n\r\n');
      const presented = url.searchParams.get('ticket');
      if (!tickets.consume(presented)) { refuse('401 Unauthorized'); return; }
      const binding = presented ? bindings.get(presented) : undefined;
      if (presented) bindings.delete(presented);
      const language = url.searchParams.get('language') ?? 'auto';
      const lane = bridge.models.find(candidate => candidate.id === url.searchParams.get('model'));
      // One ticket, one lane, one bound conversation -- same rules as /call.
      if (!lane || (workspace && (!binding || binding.expires <= Date.now())) || !LANGUAGES.includes(language)) { refuse('401 Unauthorized'); return; }
      sweep();
      if (pending >= 2) { refuse('429 Too Many Requests'); return; }
      wss.handleUpgrade(req, socket, head, client => { void openBridge(client, lane, binding, language); });
    });
  };

  return { attach, models: published(), voiceLanes: bridge.models.map(lane => lane.id) };
}
