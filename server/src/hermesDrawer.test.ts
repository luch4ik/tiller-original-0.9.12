import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// A Hermes gateway with more conversations than one drawer page, newest first.
const sessions = Array.from({ length: 120 }, (_, i) => ({ id: `routed-${i}`, title: `Chat ${i}` }));
const gateway = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://gateway');
  if (url.pathname !== '/api/sessions') { res.writeHead(404).end(); return; }
  const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 200);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  const window = sessions.slice(offset, offset + limit);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: window, has_more: window.length >= limit }));
});
gateway.listen(0, '127.0.0.1');
await once(gateway, 'listening');

const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-hermes-drawer-'));
// Listing must never reach a real Codex, whatever the code path.
const fakeCodex = path.join(stateDir, 'codex');
writeFileSync(fakeCodex, '#!/bin/sh\nexit 1\n');
chmodSync(fakeCodex, 0o700);
process.env.TILLER_STATE_DIR = stateDir;
process.env.TILLER_PROXY_URL = '';
process.env.TILLER_TUYA_URL = '';
process.env.TILLER_CLAUDE = '0';
process.env.TILLER_LAPTOP_URL = '';
process.env.TILLER_AGENT_ROUTES = '0';
process.env.TILLER_CODEX_BIN = fakeCodex;
process.env.TILLER_TOKEN = 'test-hermes-drawer-secret-not-a-production-credential';
process.env.TILLER_HERMES_KEY = 'test-only-key';
process.env.TILLER_HERMES_URL = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
after(() => {
  gateway.close();
  const vapidFile = path.join(stateDir, 'push-vapid.json');
  if (existsSync(vapidFile)) execFileSync('shred', ['-u', vapidFile]);
  rmSync(stateDir, { recursive: true, force: true });
});

const { app } = await import('./index.js');
const { mintSessionToken } = await import('./auth.js');

async function rpc(method: string, params: unknown) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }),
    });
    return { status: res.status, body: await res.json() as any };
  } finally {
    server.close();
  }
}

test('Hermes conversations page with their own cursor, and a Codex cursor never repeats them', async () => {
  const first = await rpc('thread/list', { engine: 'hermes' });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.result.data.map((row: any) => row.id), sessions.slice(0, 40).map(s => `hermes-${s.id}`));
  assert.equal(first.body.result.nextCursor, '40');
  const second = await rpc('thread/list', { engine: 'hermes', cursor: first.body.result.nextCursor });
  assert.deepEqual(second.body.result.data.map((row: any) => row.id), sessions.slice(40, 80).map(s => `hermes-${s.id}`));
  assert.equal(second.body.result.nextCursor, '80');
  // The merged drawer still opens with the first Hermes page, and says where
  // the next one starts ("load older"), with or without laptop sessions…
  const drawer = await rpc('thread/list', { limit: 40 });
  assert.equal(drawer.body.result.data.filter((row: any) => row.id.startsWith('hermes-')).length, 40);
  assert.equal(drawer.body.result.hermesCursor, '40');
  const phone = await rpc('thread/list', { pageSize: 60, includeLaptopSessions: false });
  assert.equal(phone.body.result.data.filter((row: any) => row.id.startsWith('hermes-')).length, 40);
  assert.equal(phone.body.result.hermesCursor, '40');
  // …and a page of another engine's history does not carry it again.
  const later = await rpc('thread/list', { cursor: 'codex-page-2' });
  assert.equal(later.status, 200);
  assert.equal(later.body.result.data.some((row: any) => row.id.startsWith('hermes-')), false);
});

test('picking another model in a Hermes chat re-pins that chat in place instead of failing as unsupported', async () => {
  const started = await rpc('thread/start', { engine: 'hermes' });
  assert.equal(started.status, 200);
  const threadId = started.body.result.thread.id;
  const pinned = await rpc('thread/model/set', { threadId, model: 'tiller-proxy::dashscope/qwen-3.8-flash' });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.deepEqual(pinned.body.result, {
    threadId, model: 'tiller-proxy::dashscope/qwen-3.8-flash', modelPinned: true, provider: 'hermes',
    routeLabel: pinned.body.result.routeLabel,
  });
  assert.match(pinned.body.result.routeLabel, /qwen-3\.8-flash/);
  // Same conversation, new route: a reopen reports it.
  const reopened = await rpc('thread/resume', { threadId });
  assert.equal(reopened.body.result.thread.id, threadId);
  assert.equal(reopened.body.result.thread.model, 'tiller-proxy::dashscope/qwen-3.8-flash');
  assert.equal(reopened.body.result.thread.modelPinned, true);
  // The default alias hands it back to the helm default.
  const unpinned = await rpc('thread/model/set', { threadId, model: 'hermes-agent' });
  assert.equal(unpinned.body.result.modelPinned, false);
  // A malformed route is the caller's mistake, never an engine failure.
  const invalid = await rpc('thread/model/set', { threadId, model: 'two words' });
  assert.equal(invalid.status, 400);
});
