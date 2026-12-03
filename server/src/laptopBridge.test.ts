import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { LaptopBridge, laptopThreadId, localThreadId, laptopResult, localMediaPath, localPromptId } from './laptopBridge.js';
import { verifySessionToken } from './auth.js';

const sid = 'claude-11111111-2222-4333-8444-555555555555';
const rid = laptopThreadId(sid);
const noUploads = { read(): Buffer { throw Error('Not an indexed upload'); } };
const inventory = { desktop: { available: true }, headedAgents: [], sessions: [{ id: sid, live: { state: 'idle' }, title: 'laptop agent' }] };

test('session naming settings use the authenticated laptop bridge and preserve the selected model', async () => {
  const calls: Array<{ route: string; method: string; body: unknown }> = [];
  const bridge = new LaptopBridge('http://laptop.test', 'test-secret', (async (url, init) => {
    const headers = new Headers(init?.headers);
    assert.ok(verifySessionToken('test-secret', headers.get('authorization')!.slice(7)));
    assert.equal(headers.get('x-tiller-laptop-hop'), '1');
    calls.push({ route: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
    return Response.json({ enabled: true, model: 'deepseek-flash' });
  }) as typeof fetch);
  assert.equal((await bridge.sessionNaming()).model, 'deepseek-flash');
  await bridge.sessionNaming({ enabled: true, model: 'qwen3.8-flash' });
  assert.deepEqual(calls, [
    { route: 'http://laptop.test/api/claude/session-naming', method: 'GET', body: null },
    { route: 'http://laptop.test/api/claude/session-naming', method: 'POST', body: { enabled: true, model: 'qwen3.8-flash' } },
  ]);
});
async function until(check: () => boolean, timeout = 6000) {
  const end = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < end, 'condition timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

test('laptop identity preserves installed-client engine prefixes and only rewrites protocol fields', () => {
  assert.equal(rid, 'claude-laptop-11111111-2222-4333-8444-555555555555');
  assert.equal(localThreadId(rid), sid);
  assert.equal(localThreadId('hermes-123'), null);
  const tid = 'terminal-WyJhZ2VudC1jb2RleCIsIiUwIiwxLDJd';
  assert.equal(localThreadId(laptopThreadId(tid)), tid);
  const out = laptopResult({ thread: { id: sid, turns: [{ items: [{ id: 'terminal-echo', type: 'imageView', path: '/tmp/photo.png', text: sid }] }] }, threadId: sid });
  assert.equal(out.thread.id, rid);
  assert.equal(out.threadId, rid);
  const item = out.thread.turns[0].items[0];
  assert.equal(item.id, 'terminal-echo');
  assert.equal(item.text, sid);
  assert.equal(localMediaPath(item.path), '/tmp/photo.png');
});

test('authenticated HTTP bridge discovers and opens laptop sessions, transfers uploads, and routes numeric prompts', async t => {
  const calls: any[] = [];
  let uploaded: Buffer | null = null;
  const server = createServer(async (req, res) => {
    assert.ok(verifySessionToken('test-secret', String(req.headers.authorization).slice(7)));
    assert.equal(req.headers['x-tiller-laptop-hop'], '1');
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/api/claude/sessions')) { res.end(JSON.stringify(inventory)); return; }
    if (req.url === '/api/clarifies') {
      res.end(JSON.stringify({ clarifies: [{ id: 9000000, threadId: sid, question: 'Which file?' }, { id: 9, threadId: 'hermes-hidden' }] })); return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url?.startsWith('/api/upload')) {
      uploaded = Buffer.concat(chunks);
      res.end(JSON.stringify({ path: '/home/example/uploads/photo.png' })); return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ url: req.url, body });
    res.end(JSON.stringify(req.url === '/api/rpc' ? { result: { thread: { id: body.params.threadId, turns: [] }, terminal: { available: true } } } : { ok: true }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const bridge = new LaptopBridge(`http://127.0.0.1:${(server.address() as any).port}`, 'test-secret');
  const list = await bridge.sessions(40);
  assert.equal(list.sessions[0].id, rid);
  assert.equal(list.sessions[0].source, 'laptop');
  const opened = await bridge.rpc('thread/resume', { threadId: rid }, noUploads);
  assert.equal(opened.thread.id, rid);
  assert.equal(calls[0].body.params.threadId, sid);
  const uploads = { read(file: string) { assert.equal(file, '/vps/photo.png'); return Buffer.from('photo bytes'); } };
  await bridge.rpc('turn/terminal-send', { threadId: rid, input: [{ type: 'text', text: 'inspect' }, { type: 'localImage', path: '/vps/photo.png' }] }, uploads);
  assert.equal(uploaded!.toString(), 'photo bytes');
  assert.equal(calls[1].body.params.input[1].path, '/home/example/uploads/photo.png');
  const count = calls.length;
  await assert.rejects(bridge.rpc('turn/terminal-send', { threadId: rid, input: [{ type: 'localImage', path: '/etc/passwd' }] }, noUploads), /indexed upload/);
  assert.equal(calls.length, count, 'invalid upload must fail before terminal injection');
  const [prompt] = await bridge.prompts('clarifies');
  assert.equal(prompt.threadId, rid);
  assert.equal(localPromptId(prompt.id), 9000000);
  await bridge.answer('clarifies', prompt.id, { answer: 'the first' }, noUploads);
  assert.equal(calls.at(-1).url, '/api/clarifies/9000000');
});

test('laptop outages are explicit and never become a successful empty session list', async () => {
  const bridge = new LaptopBridge('http://127.0.0.1:1', 'test', async () => { throw Error('ECONNREFUSED'); });
  await assert.rejects(bridge.sessions(40), /Laptop is unreachable/);
  await assert.rejects(bridge.rpc('thread/read', { threadId: rid }, noUploads), /Laptop is unreachable/);
  await assert.rejects(bridge.rpc('command/exec', { threadId: rid }, noUploads), /Unsupported/);
});

test('document uploads cross the laptop bridge before their host-file references are sent', async () => {
  const calls: Array<{ route: string; body: unknown }> = [];
  const bridge = new LaptopBridge('http://laptop.test', 'test-secret', (async (url, init) => {
    const route = new URL(String(url));
    if (route.pathname === '/api/upload') {
      assert.equal(route.searchParams.get('name'), 'report final.pdf');
      assert.equal(Buffer.from(init!.body as Uint8Array).toString(), 'synthetic document');
      calls.push({ route: route.pathname, body: null });
      return Response.json({ path: '/laptop/uploads/document.pdf' });
    }
    calls.push({ route: route.pathname, body: JSON.parse(String(init?.body)) });
    return Response.json({ result: {} });
  }) as typeof fetch);
  const text = 'Attached file: [report final.pdf](/vps/uploads/document.pdf)\nThis is a host-file reference; use available file tools to inspect it. Native model support for this file type is not implied.';
  const input = [{ type: 'text', text: 'Read the attachment.' }, { type: 'text', text, text_elements: [] }];
  await bridge.rpc('turn/terminal-send', { threadId: rid, input }, {
    read(file: string) {
      assert.equal(file, '/vps/uploads/document.pdf');
      return Buffer.from('synthetic document');
    },
  });
  assert.deepEqual(calls.map(call => call.route), ['/api/upload', '/api/rpc']);
  assert.equal((calls[1].body as any).params.input[1].text, text.replace('/vps/uploads/document.pdf', '/laptop/uploads/document.pdf'));
  assert.equal(input[1].text, text, 'The original client echo must keep its own upload path');
  const count = calls.length;
  await assert.rejects(bridge.rpc('turn/terminal-send', { threadId: rid, input }, noUploads), /indexed upload/);
  assert.equal(calls.length, count, 'Unowned document references must fail before upload or terminal input');
});

test('SSE relays laptop-only events, reconnects with cursor, resets after restart and reattaches opened transcripts', async t => {
  let stream: ServerResponse | undefined;
  let connections = 0;
  const cursors: unknown[] = [];
  let resumes = 0;
  const events: Array<{ method: string; params: any }> = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/api/events') {
      connections++;
      cursors.push(req.headers['last-event-id']);
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: ready\ndata: {"seq":${connections === 1 ? 10 : 0}}\n\n`);
    } else if (req.url?.startsWith('/api/claude/sessions')) {
      res.end(JSON.stringify(inventory));
    } else if (req.url === '/api/rpc') {
      resumes++;
      res.end(JSON.stringify({ result: { thread: { id: sid, turns: [] } } }));
    } else { res.writeHead(404).end(); }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bridge = new LaptopBridge(`http://127.0.0.1:${(server.address() as any).port}`, 'test');
  t.after(() => { bridge.stop(); server.closeAllConnections(); server.close(); });
  bridge.start((method, params) => events.push({ method, params }));
  await until(() => events.some(e => e.method === 'tiller/sessions'));
  await bridge.rpc('thread/resume', { threadId: rid }, noUploads);
  const send = (seq: number, method: string, params: any) => stream!.write(`id: ${seq}\ndata: ${JSON.stringify({ method, params })}\n\n`);
  send(11, 'item/completed', { threadId: sid, item: { id: 'reply', text: 'hello' } });
  send(12, 'item/completed', { threadId: 'hermes-cloud', item: { text: 'never forward' } });
  await until(() => events.some(e => e.method === 'item/completed'));
  assert.equal(events.find(e => e.method === 'item/completed')!.params.threadId, rid);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(events.filter(e => e.method === 'item/completed').length, 1);
  stream!.end();
  await until(() => connections === 2 && resumes >= 2);
  assert.equal(cursors[1], '12');
  assert.ok(events.some(e => e.method === 'tiller/laptopStatus' && e.params.connected === false));
  stream!.end();
  await until(() => connections === 3);
  assert.equal(cursors[2], '0', 'laptop restart resets its event sequence');
});


test('the Live inventory omits detached workers while explicit inventory still includes them', async () => {
  let reads = 0;
  const bridge = new LaptopBridge('http://laptop.test', 'test-secret', (async (url) => {
    assert.equal(new URL(String(url)).searchParams.get('includeDetached'), '1');
    reads++;
    return Response.json({ desktop: { available: true }, sessions: [
      { id: 'terminal-visible', live: { wrapper: 'codex56' }, detached: false },
      { id: 'terminal-old-worker', live: null, detached: true },
      { id: 'claude-history', live: null, detached: false },
    ] });
  }) as typeof fetch);
  assert.deepEqual((await bridge.sessions(40)).sessions.map(s => s.id), ['terminal-laptop-visible', 'claude-laptop-history']);
  assert.deepEqual((await bridge.sessions(40, true)).sessions.map(s => s.id), ['terminal-laptop-visible', 'terminal-laptop-old-worker', 'claude-laptop-history']);
  assert.equal(reads, 1, 'display filtering must not destroy the full inventory cache');
});

test('a slow or unreachable laptop keeps its last list on screen, marked stale', async () => {
  // Under load the laptop helm takes seconds to list; the VPS used to answer
  // every such read with 502 "Laptop is unreachable" and an empty drawer.
  let mode: 'ok' | 'slow' | 'down' = 'ok';
  let calls = 0;
  const bridge = new LaptopBridge('http://laptop.test', 'test-secret', (async () => {
    calls++;
    if (mode === 'down') throw new Error('connect ECONNREFUSED');
    if (mode === 'slow') await new Promise(resolve => setTimeout(resolve, 2500));
    return Response.json(inventory);
  }) as typeof fetch);
  const first = await bridge.sessions(40);
  assert.equal(first.sessions[0].id, rid);
  assert.equal((first.desktop as any).stale, undefined);

  // A push says the list moved, and the laptop is now slow: the reader gets the
  // cached rows within the wait instead of waiting out the laptop.
  (bridge as any).dirty = true;
  mode = 'slow';
  const started = Date.now();
  const slow = await bridge.sessions(40);
  assert.ok(Date.now() - started < 2400, 'answered from the cache before the slow listing finished');
  assert.equal(slow.sessions[0].id, rid);
  assert.equal((slow.desktop as any).stale, true);
  assert.equal(typeof (slow.desktop as any).listedAt, 'number');
  await until(() => !(bridge as any).listing);
  const caughtUp = await bridge.sessions(40);
  assert.equal((caughtUp.desktop as any).stale, undefined, 'the slow listing still landed for the next read');

  // Down entirely: still the last good list, never a throw while it is recent.
  (bridge as any).dirty = true;
  mode = 'down';
  const down = await bridge.sessions(40);
  assert.equal(down.sessions[0].id, rid);
  assert.equal((down.desktop as any).stale, true);

  // Nothing recent enough to show: the failure is reported as before.
  (bridge as any).cache.at = Date.now() - 11 * 60_000;
  await assert.rejects(bridge.sessions(40), /Laptop is unreachable/);
  assert.ok(calls >= 4);
});

test('the laptop refusing the bridge is an upstream failure, never a sign-out for the phone', async () => {
  const bridge = new LaptopBridge('http://laptop.test', 'test-secret', (async () =>
    Response.json({ error: 'Unauthorized' }, { status: 401 })) as typeof fetch);
  await assert.rejects(bridge.rpc('thread/read', { threadId: rid }, noUploads), (error: any) => {
    assert.equal(error.status, 502);
    assert.equal(error.code, 'laptop_auth');
    return true;
  });
});

test('laptop media rewriting leaves file changes and tool arguments on the original host path', () => {
  const out = laptopResult({ items: [
    { type: 'fileChange', changes: [{ path: '/repo/main.ts' }] },
    { type: 'mcpToolCall', arguments: { path: '/repo', images: ['/repo/source.png'] } },
    { type: 'userMessage', content: [{ type: 'localImage', path: '/tmp/photo.png' }] },
    { type: 'imageView', path: '/tmp/plot.png' },
  ] });
  assert.equal(out.items[0].changes[0].path, '/repo/main.ts');
  assert.equal(out.items[1].arguments.path, '/repo');
  assert.deepEqual(out.items[1].arguments.images, ['/repo/source.png']);
  assert.equal(out.items[2].content[0].path, '/__tiller_laptop__/tmp/photo.png');
  assert.equal(out.items[3].path, '/__tiller_laptop__/tmp/plot.png');
  assert.deepEqual(laptopResult(out), out, 'media rewriting is idempotent');
});

test('reconnect resumes only recently opened live threads with at most two RPCs at once', async () => {
  let running = 0;
  let maximum = 0;
  const resumed: string[] = [];
  const bridge = new LaptopBridge('http://laptop.test', 'test', (async (url, init) => {
    if (String(url).includes('/sessions')) return Response.json({ sessions: [
      ...['one', 'two', 'three', 'old'].map(id => ({ id: 'claude-' + id, live: {} })),
      { id: 'claude-closed', live: null },
    ] });
    const id = JSON.parse(String(init?.body)).params.threadId;
    resumed.push(id); maximum = Math.max(maximum, ++running);
    await new Promise(resolve => setTimeout(resolve, 10));
    running--; return Response.json({ result: {} });
  }) as typeof fetch);
  const internals = bridge as any;
  internals.connected = true;
  for (const id of ['one', 'two', 'three', 'closed']) internals.watched.set('claude-' + id, Date.now());
  internals.watched.set('claude-old', Date.now() - 31 * 60_000);
  await internals.resumeRecent(0);
  assert.deepEqual(resumed.sort(), ['claude-one', 'claude-three', 'claude-two']);
  assert.equal(maximum, 2);
  assert.equal(internals.watched.has('claude-old'), false);
});

test('desk presence is asked once per burst and unknown on any failure', async () => {
  const { LaptopBridge, isLaptopSessionThread } = await import('./laptopBridge.js');
  let calls = 0;
  const bridge = new LaptopBridge('http://laptop.test', 'secret', (async (url: string) => {
    calls++;
    assert.equal(String(url), 'http://laptop.test/api/desk/presence');
    return Response.json({ inUse: true });
  }) as any);
  assert.equal(await bridge.deskInUse(1000), true);
  assert.equal(await bridge.deskInUse(5000), true);
  assert.equal(calls, 1);
  const down = new LaptopBridge('http://laptop.test', 'secret', (async () => { throw new Error('offline'); }) as any);
  assert.equal(await down.deskInUse(), null);
  assert.equal(isLaptopSessionThread('claude-laptop-abc'), true);
  assert.equal(isLaptopSessionThread('terminal-laptop-x'), true);
  assert.equal(isLaptopSessionThread('hermes-abc'), false);
  assert.equal(isLaptopSessionThread(undefined), false);
});
