import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test, { after } from 'node:test';
import { WebSocket } from 'ws';

// A helm with no desktop session and no laptop bridge: no screen to show. The
// auth gate is what matters — a laptop screen must never open without a
// session or a one-use ticket.
const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-screen-route-'));
process.env.TILLER_STATE_DIR = stateDir;
process.env.XDG_RUNTIME_DIR = stateDir;
process.env.TILLER_PROXY_URL = '';
process.env.TILLER_TUYA_URL = '';
process.env.TILLER_CLAUDE = '0';
process.env.TILLER_LAPTOP_URL = '';
process.env.TILLER_TOKEN = 'test-screen-route-secret-not-a-production-credential';
after(() => rmSync(stateDir, { recursive: true, force: true }));

const { app, attachScreen } = await import('./index.js');
const { mintSessionToken } = await import('./auth.js');

async function serve() {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  attachScreen(server);
  return { server, port: (server.address() as { port: number }).port };
}
async function upgrade(port: number, query = '', headers: Record<string, string> = {}): Promise<number> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/screen/ws${query}`, { headers });
  return new Promise(resolve => {
    socket.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    socket.on('open', () => { socket.close(); resolve(101); });
    socket.on('error', () => resolve(-1));
  });
}

test('the screen socket refuses anyone without a session or a ticket', async () => {
  const { server, port } = await serve();
  try {
    assert.equal(await upgrade(port), 401);
    assert.equal(await upgrade(port, '?ticket=made-up'), 401);
    const bearer = { authorization: `Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}` };
    // Signed in, but this helm has nothing to show.
    assert.equal(await upgrade(port, '', bearer), 404);
    const ticket = await fetch(`http://127.0.0.1:${port}/api/screen/ticket`, { method: 'POST', headers: bearer });
    assert.equal(ticket.status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/screen/ticket`, { method: 'POST' })).status, 401);
  } finally { server.close(); }
});
