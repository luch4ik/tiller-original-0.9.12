import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// The coding engines are hidden on every production helm (TILLER_AGENT_ROUTES=0).
// Listing threads there must not spawn Codex: the resident app-server had no
// ChatGPT login and logged token-refresh 401s every three minutes for days.
const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-hidden-engines-'));
const marker = path.join(stateDir, 'codex-spawned');
const fakeCodex = path.join(stateDir, 'codex');
writeFileSync(fakeCodex, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
chmodSync(fakeCodex, 0o700);
writeFileSync(path.join(stateDir, 'codex-threads.json'), JSON.stringify([{ id: 'cached-codex-thread', preview: 'kept' }]));
process.env.TILLER_STATE_DIR = stateDir;
process.env.TILLER_PROXY_URL = '';
process.env.TILLER_TUYA_URL = '';
process.env.TILLER_CLAUDE = '0';
process.env.TILLER_LAPTOP_URL = '';
process.env.TILLER_AGENT_ROUTES = '0';
process.env.TILLER_CODEX_BIN = fakeCodex;
process.env.TILLER_TOKEN = 'test-hidden-engines-secret-not-a-production-credential';
after(() => rmSync(stateDir, { recursive: true, force: true }));

const { app } = await import('./index.js');
const { mintSessionToken } = await import('./auth.js');

async function rpc(method: string, params: unknown) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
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

test('thread/list serves the cached Codex rows without spawning Codex while the engines are hidden', async () => {
  const listed = await rpc('thread/list', { limit: 40 });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.result.data.map((row: any) => row.id), ['cached-codex-thread']);
  const archived = await rpc('thread/list', { archived: true });
  assert.equal(archived.status, 200);
  assert.deepEqual(archived.body.result.data, []);
  assert.equal(existsSync(marker), false, 'listing threads spawned the hidden Codex engine');
});
