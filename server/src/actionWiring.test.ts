import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// The real helm wiring, with no home bridge and a gate host that cannot resolve. This test never
// runs a gate action: through index.js a gate run would reach the real PalGate opener.
const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-action-wiring-'));
process.env.TILLER_STATE_DIR = stateDir;
process.env.TILLER_PROXY_URL = '';
process.env.TILLER_TUYA_URL = '';
process.env.TILLER_CLAUDE = '0';
process.env.TILLER_LAPTOP_URL = '';
process.env.TILLER_GOODBYE = '';
process.env.TILLER_GATE_HOST = 'tiller-test-no-such-gate-host.invalid';
process.env.TILLER_TOKEN = 'test-action-wiring-secret-not-a-production-credential';
after(() => rmSync(stateDir, { recursive: true, force: true }));

const { app } = await import('./index.js');
const { mintScopedToken, mintSessionToken } = await import('./auth.js');
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(() => server.close());
const session = mintSessionToken(process.env.TILLER_TOKEN!);

async function call(method: string, url: string, bearer?: string, body?: unknown) {
  const response = await fetch(base + url, { method,
    headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}

test('the helm mounts the actions API behind the owner session', async () => {
  assert.equal((await call('GET', '/api/actions')).status, 401);
  const catalog = await call('GET', '/api/actions', session);
  assert.equal(catalog.status, 200);
  const ids = catalog.body.actions.map((row: { id: string }) => row.id);
  assert.ok(ids.includes('gate.btzet') && ids.includes('lights.all.off') && ids.includes('tv.off'));
  // No bridge on this helm: the fixed composites stay listed (stable ids) and say why they cannot run;
  // per-gang actions exist only where an inventory does.
  const all = catalog.body.actions.find((row: { id: string }) => row.id === 'lights.all.off');
  assert.equal(all.available, false);
  assert.match(all.reason, /No home bridge/);
  assert.equal(catalog.body.actions.some((row: { id: string }) => row.id.startsWith('light.')), false);
  const run = await call('POST', '/api/actions/lights.all.off/run', session, {});
  assert.equal(run.status, 503);
  assert.equal((await call('POST', '/api/actions/routine.goodbye-lights/run', session, {})).status, 503);
});

test('other credentials do not open the actions API', async () => {
  // A scoped deploy or home-gates token is not a session and not an action key.
  for (const scope of ['deploy', 'home-gates', 'home-shadow']) {
    const token = mintScopedToken(process.env.TILLER_TOKEN!, scope);
    assert.equal((await call('GET', '/api/actions', token)).status, 401, scope);
  }
  // Key management is session-only; an action key minted here cannot manage keys.
  const minted = await call('POST', '/api/actions/keys', session, { label: 'wiring test' });
  assert.equal(minted.status, 201);
  assert.equal((await call('GET', '/api/actions', minted.body.token)).status, 200);
  assert.equal((await call('GET', '/api/actions/keys', minted.body.token)).status, 401);
  // An action key is not a session anywhere else on the helm.
  assert.equal((await call('GET', '/api/tuya/devices', minted.body.token)).status, 401);
  assert.equal((await call('GET', '/api/home/gates', minted.body.token)).status, 401);
  // Not the engines (RPC = code execution on this host), not agent spawning.
  assert.equal((await call('POST', '/api/rpc', minted.body.token, { method: 'thread/list', params: {} })).status, 401);
  assert.equal((await call('POST', '/api/claude/sessions/spawn', minted.body.token, { engine: 'claude' })).status, 401);
  // And a key cannot widen itself: no minting a gate key, no editing its own grant, no relaxing near-home.
  assert.equal((await call('POST', '/api/actions/keys', minted.body.token, { label: 'escalate', gates: 'all', nearHome: 'off' })).status, 401);
  assert.equal((await call('POST', `/api/actions/keys/${minted.body.key.id}`, minted.body.token, { gates: 'all' })).status, 401);
  assert.equal((await call('POST', '/api/actions/settings', minted.body.token, { unattendedSessionGatesNearHome: 'off' })).status, 401);
  assert.equal((await call('GET', '/api/actions/audit', minted.body.token)).status, 401);
  const keys = await call('GET', '/api/actions/keys', session);
  assert.deepEqual(keys.body.keys.find((row: { id: string }) => row.id === minted.body.key.id).gates, [], 'the grant is unchanged');
});
