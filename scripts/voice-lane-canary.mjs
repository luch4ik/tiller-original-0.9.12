/**
 * Live check of a bridge voice lane through the real helm.
 *
 * The helm's own unit tests prove the socket route; the bridge's prove the
 * vendor translation. This is the only thing that proves the two are actually
 * wired together -- ticket, tunnel, bridge and vendor, in the deployed process.
 *
 *   node --import tsx scripts/voice-lane-canary.mjs [model] [--no-tools]
 *
 * It mints a session from the helm's own env (TILLER_TOKEN is the signing
 * secret, not a bearer), so it must run on the helm host. A run with tools
 * creates a scratch Hermes thread to bind the call to -- that is the same
 * thing the app does when you start voice outside a Hermes conversation.
 */
import {readFileSync} from 'node:fs';
import {WebSocket} from 'ws';
import {mintSessionToken} from '../server/src/auth.js';

const MODEL = process.argv[2] || 'gemini-3.8-live';
const WITH_TOOLS = !process.argv.includes('--no-tools');
const HELM = process.env.TILLER_CANARY_URL || 'http://127.0.0.1:4173';

// Point this at another helm's env file (a private workspace keeps its own) and
// set TILLER_CANARY_URL to that helm, to check a sealed instance end to end.
// TILLER_CANARY_SECRET takes the signing secret directly instead, which is what
// lets this run from anywhere rather than only beside the helm's own env.
const secret = process.env.TILLER_CANARY_SECRET || (() => {
  const file = process.env.TILLER_CANARY_ENV || `${process.env.HOME}/.config/tiller/env`;
  const parsed = Object.fromEntries(readFileSync(file, 'utf8')
    .split('\n').filter(line => line.includes('=') && !line.trim().startsWith('#'))
    .map(line => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()]));
  return parsed.TILLER_TOKEN;
})();
if (!secret) throw Error('no signing secret: set TILLER_CANARY_SECRET or TILLER_CANARY_ENV');

const session = mintSessionToken(secret, Date.now(), 10 * 60_000);
const helm = (path, body) => fetch(HELM + path, {method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ' + session},
  body: JSON.stringify(body ?? {})});

const ticket = await (await helm('/api/realtime/ticket', {threadId: null})).json();
const lane = ticket.modelDetails.find(detail => detail.id === MODEL);
if (!lane) throw Error(`${MODEL} is not published by this helm`);
console.log(`lane ${MODEL} transport=${lane.transport} thread=${ticket.threadId}`);

const url = new URL('/api/realtime/voice', HELM.replace(/^http/, 'ws'));
url.searchParams.set('ticket', ticket.ticket);
url.searchParams.set('model', MODEL);
url.searchParams.set('language', 'en');
const socket = new WebSocket(url);

const seen = new Map();
const audio = {bytes: 0, transcript: ''};
let callToken;
let toolCall;
const idle = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (ready, ms = 45_000) => {
  const end = Date.now() + ms;
  while (!ready() && Date.now() < end) await idle(100);
  return ready();
};

socket.on('message', raw => {
  const event = JSON.parse(raw.toString());
  seen.set(event.type, (seen.get(event.type) ?? 0) + 1);
  if (event.type === 'session.created') callToken = event.session?.callToken;
  if (event.type === 'response.output_audio.delta' && typeof event.delta === 'string') audio.bytes += Buffer.from(event.delta, 'base64').length;
  if (event.type === 'response.output_audio_transcript.delta') audio.transcript += event.delta;
  if (event.type === 'response.function_call_arguments.done') toolCall = event;
  if (event.type === 'error') console.log('  error:', JSON.stringify(event.error).slice(0, 160));
});

await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
socket.send(JSON.stringify({type: 'conversation.item.create', item: {type: 'message', role: 'user',
  content: [{type: 'input_text', text: WITH_TOOLS
    ? 'Ask my workspace assistant to list what it can do, then summarise it in one sentence.'
    : 'Say exactly: voice lane test successful.'}]}}));

if (!await waitFor(() => callToken)) throw Error('no session.created reached the client');
console.log(`session.created callToken=${String(callToken).slice(0, 12)}…`);

// The client owns the tool loop, exactly as it does for the WebRTC lanes.
if (WITH_TOOLS && await waitFor(() => toolCall, 60_000)) {
  console.log(`tool call ${toolCall.name}(${toolCall.arguments})`);
  const turn = await (await helm('/api/realtime/workspace-turn',
    {callToken, callId: toolCall.call_id, text: JSON.parse(toolCall.arguments).text})).json();
  if (turn.error) throw Error('workspace turn failed: ' + turn.error);
  console.log(`workspace answered ${turn.output.length} chars`);
  socket.send(JSON.stringify({type: 'conversation.item.create', item: {
    type: 'function_call_output', call_id: toolCall.call_id, output: turn.output}}));
  socket.send(JSON.stringify({type: 'response.create', response: {tool_choice: 'none'}}));
}

await waitFor(() => audio.bytes > 0 && (seen.get('response.done') ?? 0) > 0, 60_000);
await idle(500);
socket.close();

const verdict = {model: MODEL, audioBytes: audio.bytes, transcript: audio.transcript.slice(0, 200),
  toolCall: toolCall?.name ?? null, events: [...seen.keys()].sort()};
console.log('\nRESULT ' + JSON.stringify(verdict));
console.log(audio.bytes > 0 ? 'PASS: the lane produced audio through the helm' : 'FAIL: no audio reached the client');
process.exit(audio.bytes > 0 ? 0 : 1);
