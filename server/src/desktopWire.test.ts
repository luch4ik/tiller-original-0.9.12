import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { WebSocket } from 'ws';
import { DesktopAdapter } from './desktopAdapter.js';
import { DesktopHub, DesktopSseParser, TOPIC_RETENTION_MS, desktopModels, parseDesktopFrame, reconnectPolicy } from './desktopWire.js';

test('frozen SSE parser joins multiline data, accepts both delimiters, skips DONE without stopping', () => {
  const parser = new DesktopSseParser();
  const encoded = 'event: first\r\ndata: {"message":\r\ndata: "hello"}\r\n\r\n'
    + 'event: heartbeat\ndata: {}\n\ndata: [DONE]\n\n'
    + 'event: last\ndata: {"type":"message_stream_complete"}\n\n';
  const actual = [...encoded].flatMap(character => parser.push(character));
  assert.deepEqual(actual, [
    { event: 'first', data: { message: 'hello' } },
    { event: 'last', data: { type: 'message_stream_complete' } },
  ]);
});

test('serialized pubsub catchup has a deterministic linear lineage and explicit completion', () => {
  let id = 0;
  const hub = new DesktopHub(() => 1000, () => `si_${++id}`);
  hub.item('c', 't', { message: 'first' }, 'first');
  hub.item('c', 't', { message: 'second' });
  hub.done('c', 't');
  const topic = hub.topicId('c', 't');
  const frame = JSON.parse(JSON.stringify([{ id: 2, reply: hub.subscribe(topic, '0') }]));
  assert.equal(frame[0].reply.type, 'subscribe');
  assert.equal(frame[0].reply.recovered, true);
  assert.equal(frame[0].reply.last_offset, '4');
  let parent = null;
  for (const publication of frame[0].reply.catchups) {
    assert.equal(publication.type, 'message');
    assert.equal(publication.topic_id, topic);
    assert.equal(publication.payload.type, 'conversation-turn-stream');
    const payload = publication.payload.payload;
    if (payload.type !== 'stream-item') continue;
    assert.equal(payload.parent_stream_item_id, parent);
    assert.ok(parseDesktopFrame(payload.encoded_item));
    parent = payload.stream_item_id;
  }
  assert.equal(parent, 'si_3');
  assert.equal(frame[0].reply.catchups.at(-1).payload.payload.type, 'done');
  assert.equal(hub.subscribe(topic, '2').catchups.length, 2);
  assert.equal(hub.subscribe(topic, '999').recovered, false);
  assert.deepEqual(hub.handoff('c', 't'), { type: 'stream_handoff', turn_exchange_id: 't', options: [
    { type: 'resume_sse_endpoint' }, { type: 'subscribe_ws_topic', topic_id: topic },
  ] });
});

test('retention expires after exactly 25 minutes and reconnect policies match frozen client', () => {
  let now = 0;
  const hub = new DesktopHub(() => now);
  const topic = hub.ensure('c', 't');
  hub.done('c', 't');
  now = TOPIC_RETENTION_MS - 1;
  assert.equal(hub.subscribe(topic, '0').recovered, true);
  now++;
  assert.equal(hub.subscribe(topic, '0').recovered, false);
  const foreground = reconnectPolicy(false, () => 0.5);
  const background = reconnectPolicy(true, () => 0.5);
  assert.equal(foreground.maxRetries, 20);
  assert.equal(foreground.delay(0), 3000);
  assert.equal(foreground.delay(1), 4500);
  assert.equal(foreground.delay(20), null);
  assert.equal(background.maxRetries, 5);
  assert.equal(background.delay(0), 6000);
  assert.equal(background.delay(1), 12000);
  assert.equal(background.delay(5), null);
});

test('model slugs preserve model plus provider when IDs collide', () => {
  const result = desktopModels({ models: [
    { id: 'same', label: 'Native', provider: null },
    { id: 'same', label: 'Proxy', provider: 'farmproxy' },
  ], suggested: null });
  assert.deepEqual(result.models.map(model => model.slug), ['codex::same', 'farmproxy::same']);
  assert.deepEqual(Object.keys(result).sort(), ['categories','default_model_slug','internal_groups','models','slider_settings','versions','workspace_model_policy'].sort());
});

test('real HTTP SSE handoff/resume and WS serialized commands exercise the adapter', async () => {
  const app = express();
  app.use(express.json());
  const route = { id: 'test-model', label: 'Transport fixture', provider: 'farmproxy' };
  const calls: { method: string; params: any }[] = [];
  const adapter = new DesktopAdapter({
    auth: (_req, _res, next) => next(), websocketAuth: request => request.headers.authorization === 'Bearer transport-test',
    websocketUrl: request => `ws://${request.headers.host}/api/celsius/ws`,
    models: async () => ({ models: [route], suggested: route }),
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/start') return { thread: { id: 'c' } };
      if (method === 'turn/start') {
        adapter.notification('turn/started', { threadId: 'c', turn: { id: 't' } });
        adapter.notification('item/completed', { threadId: 'c', turnId: 't', item: { id: 'a', type: 'agentMessage', text: 'Transport test only.' } });
        adapter.notification('turn/completed', { threadId: 'c', turn: { id: 't', status: 'completed' } });
        return { turn: { id: 't' } };
      }
      return {};
    },
  });
  adapter.routes(app);
  const server = app.listen(0, '127.0.0.1');
  adapter.attach(server);
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;
  let client: WebSocket | undefined;
  try {
    const response = await fetch(`${base}/api/f/conversation`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'farmproxy::test-model', messages: [{ author: { role: 'user' }, content: { parts: ['hello'] } }] }),
    });
    assert.equal(response.status, 200);
    const handoff = parseDesktopFrame(await response.text())?.data as any;
    assert.equal(handoff.type, 'stream_handoff');
    assert.equal(calls[0].params.modelProvider, 'farmproxy');
    const discovery = await fetch(`${base}/api/celsius/ws/user`).then(response => response.json()) as any;
    const frames: any[] = [];
    client = new WebSocket(discovery.websocket_url, { headers: { Authorization: 'Bearer transport-test' } });
    client.on('message', data => frames.push(JSON.parse(data.toString())));
    await once(client, 'open');
    const topic = handoff.options[1].topic_id;
    client.send(JSON.stringify([
      { id: 1, command: { type: 'connect' } },
      { id: 2, command: { type: 'subscribe', topic_id: topic, offset: '0' } },
    ]));
    const deadline = Date.now() + 4000;
    while (!frames.some(frame => frame.some((item: any) => item.id === 2))) {
      assert.ok(Date.now() < deadline, 'WS first topic activity arrived within 5 seconds');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const reply = frames.flat().find(item => item.id === 2).reply;
    assert.equal(reply.recovered, true);
    assert.equal(reply.catchups.at(-1).payload.payload.type, 'done');
    const resumed = await fetch(`${base}/api/f/conversation/resume`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_id: 'c', turn_exchange_id: 't' }),
    });
    const parser = new DesktopSseParser();
    const events = parser.push(await resumed.text());
    assert.equal((events.at(-1)?.data as any).type, 'message_stream_complete');
    assert.equal((events[0].data as any).message.content.parts[0], 'Transport test only.');
    const before = calls.length;
    const rejected = await fetch(`${base}/api/f/conversation`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'missing-route' }),
    });
    assert.equal(rejected.status, 502);
    assert.match((await rejected.json() as any).error, /Exact model route unavailable/);
    assert.equal(calls.length, before, 'no backend fallback called');
  } finally {
    client?.terminate(); adapter.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
