// Synthetic, loopback-only phone fixture. Never retain or forward microphone bytes.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { TurnSubmissions } from '../../../server/src/turnSubmissions.ts';
const audio = readFileSync('/tmp/tiller-synthetic-speech.mp3');
const clients = new Set(), sockets = new Set(), events = [], threads = new Map();
const ledger = new TurnSubmissions();
let seq = 0, starts = 0, stt = 0, offlineUntil = 0, dropAck = false, sttDelay = 0, cutNext = false;
const model = { id: 'synthetic-qa', label: 'Synthetic QA (no model)', provider: 'hermes' };
const packet = event => 'data: ' + JSON.stringify(event) + '\n\n';
const emit = (method, params) => {
  const event = { seq: ++seq, method, params }; events.push(event);
  for (const res of clients) res.write(packet(event));
};
const json = (res, value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/qa/status') return json(res, { starts, stt, threads: [...threads.values()] });
  if (url.pathname === '/qa/offline') {
    offlineUntil = Date.now() + 12000; json(res, { offlineMs: 12000 });
    setTimeout(() => { for (const socket of sockets) socket.destroy(); }, 100); return;
  }
  if (url.pathname === '/qa/drop-ack') { dropAck = true; return json(res, {}); }
  if (url.pathname === '/qa/cut-next') { cutNext = true; return json(res, {}); }
  if (url.pathname === '/qa/stt-delay') { sttDelay = Number(url.searchParams.get('ms')); return json(res, {}); }
  if (Date.now() < offlineUntil) { req.socket.destroy(); return; }
  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); clients.add(res);
    for (const event of events.filter(e => e.seq > Number(req.headers['last-event-id'] || 0))) res.write(packet(event));
    req.on('close', () => clients.delete(res)); return;
  }
  if (url.pathname === '/api/stt') {
    for await (const chunk of req) void chunk; stt++;
    setTimeout(() => json(res, { text: 'Synthetic voice draft 7294' }), sttDelay); return;
  }
  if (url.pathname === '/api/fs/media') { res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end(audio); return; }
  let body = ''; for await (const chunk of req) body += chunk;
  const data = body ? JSON.parse(body) : {};
  if (url.pathname === '/api/session') return json(res, { authenticated: true, sessionToken: 'ts1.synthetic-qa-only' });
  if (url.pathname === '/api/models') return json(res, { models: [model], suggested: model });
  if (url.pathname === '/api/gen/speech') return json(res, { path: '/tmp/tiller-synthetic-speech.mp3' });
  if (url.pathname !== '/api/rpc') return json(res, { skills: [], peers: [], suggestions: [], sessions: [], approvals: [], clarifies: [], devices: [], calls: [], models: [], presets: [] });
  const { method, params = {} } = data;
  if (method === 'thread/list') return json(res, { result: { data: [...threads.values()] } });
  if (method === 'thread/start') {
    const thread = { id: 'hermes-qa-' + (threads.size+1), name: 'Synthetic recovery QA', model: model.id, turns: [] };
    threads.set(thread.id, thread); return json(res, { result: { thread } });
  }
  if (method === 'thread/resume') return json(res, { result: { thread: threads.get(params.threadId) } });
  if (method === 'turn/start') {
    try {
      const result = await ledger.run(method, params, async () => {
        starts++;
        const thread = threads.get(params.threadId);
        const turn = { id: 'turn-' + starts, status: 'inProgress', items: [{ id: 'user-' + starts, clientId: params.clientUserMessageId, type: 'userMessage', content: params.input }] };
        thread.turns.push(turn);
        emit('turn/started', { threadId: thread.id, turn });
        emit('item/completed', { threadId: thread.id, turnId: turn.id, item: turn.items[0] });
        if (cutNext) {
          cutNext = false;
          setTimeout(() => {
            offlineUntil = Date.now() + 12000;
            for (const socket of sockets) socket.destroy();
          }, 500);
        }
        setTimeout(() => {
          const item = { id: 'reply-' + turn.id, type: 'agentMessage', text: 'RECOVERY_OK_7294' };
          turn.items.push(item); turn.status = 'completed';
          emit('item/completed', { threadId: thread.id, turnId: turn.id, item });
          emit('turn/completed', { threadId: thread.id, turn });
        }, 5000);
        return {};
      });
      if (dropAck) { dropAck = false; res.destroy(); return; }
      return json(res, { result });
    } catch (err) { return json(res, { error: err.message }, 502); }
  }
  return json(res, { result: {} });
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
server.listen(4188, '127.0.0.1', () => console.log('Synthetic QA fixture on loopback :4188'));
setInterval(() => { for (const res of clients) res.write(': keepalive\n\n'); }, 1000).unref();
