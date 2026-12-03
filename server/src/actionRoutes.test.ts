import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import express from 'express';
import { registerActionRoutes } from './actionRoutes.js';
import type { ActionExecutors, TrackedFix } from './actions.js';

const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-action-routes-'));
const gateCalls: string[] = [];
const tuyaCalls: unknown[][] = [];
let tracked: TrackedFix | null = null;

const executors: ActionExecutors = {
  tuya: async (deviceId, code, value) => { tuyaCalls.push([deviceId, code, value]); return { status: 200, body: { ok: true, via: 'lan' } }; },
  // A fake: the real opener is only ever injected by index.ts.
  gate: async gate => { gateCalls.push(gate); return { status: 'command-accepted', gate }; },
  bridgeUrl: '',
  goodbyeCommand: '',
  devices: async () => ({ devices: [{ id: '000000000000000000000f', name: 'Main light', category: 'kg', kind: 'switch', online: true, controllable: true,
    gangs: [{ code: 'switch_1', name: 'Kitchen' }, { code: 'switch_2', name: 'Living room' }], status: { switch_1: true, switch_2: false } }] }),
  trackedLocation: () => tracked,
};

const app = express();
app.use(express.json());
const SESSION = 'test-session-bearer-value';
registerActionRoutes(app, {
  stateDir,
  signingSecret: 'route-test-signing-secret-not-production',
  // The helm accepts the session as a bearer header or as its cookie (index.ts presentedToken).
  isSession: req => req.get('authorization') === `Bearer ${SESSION}` || req.get('cookie') === `tiller_session=${SESSION}`,
  bearer: req => req.get('authorization')?.startsWith('Bearer ') ? req.get('authorization')!.slice(7) : null,
  executors,
});
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.close(); rmSync(stateDir, { recursive: true, force: true }); });

async function call(method: string, url: string, bearer: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + url, {
    method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) as any };
}

test('nobody without a session or an action key gets the catalog or a run', async () => {
  assert.equal((await call('GET', '/api/actions', null)).status, 401);
  assert.equal((await call('POST', '/api/actions/light.kitchen.on/run', null, {})).status, 401);
  assert.equal((await call('POST', '/api/actions/light.kitchen.on/run', 'tak1.000000000000.' + 'A'.repeat(43), {})).status, 401);
  assert.equal(tuyaCalls.length, 0);
});

test('the session sees every action and runs one; strict bodies; idempotency header; no-store', async () => {
  const catalog = await call('GET', '/api/actions', SESSION);
  assert.equal(catalog.status, 200);
  assert.equal(catalog.headers.get('cache-control'), 'private, no-store');
  assert.equal(catalog.body.principal.kind, 'session');
  assert.ok(catalog.body.actions.some((row: any) => row.id === 'gate.btzet' && row.needsConfirm && row.permitted));
  assert.ok(catalog.body.actions.every((row: any) => !('plan' in row)));
  assert.equal((await call('POST', '/api/actions/light.kitchen.on/run', SESSION, { confrim: true })).status, 400);
  assert.equal((await call('POST', '/api/actions/Light.Kitchen/run', SESSION, {})).status, 400);
  const first = await call('POST', '/api/actions/light.kitchen.on/run', SESSION, {}, { 'idempotency-key': 'route-idem-0001' });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'command-accepted');
  const again = await call('POST', '/api/actions/light.kitchen.on/run', SESSION, {}, { 'idempotency-key': 'route-idem-0001' });
  assert.equal(again.body.replayed, true);
  assert.equal(tuyaCalls.length, 1);
  const polled = await call('GET', '/api/actions/runs/route-idem-0001', SESSION);
  assert.equal(polled.status, 200);
  assert.equal(polled.body.actionId, 'light.kitchen.on');
});

test('gate runs need confirm (body or query) and use the injected opener once', async () => {
  const refused = await call('POST', '/api/actions/gate.shlomi/run', SESSION, {});
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /confirm/);
  assert.equal(gateCalls.length, 0);
  const ok = await call('POST', '/api/actions/gate.shlomi/run?confirm=true', SESSION);
  assert.equal(ok.status, 200);
  assert.deepEqual(gateCalls, ['shlomi']);
});

test('action keys: minted once by the session, scoped, unable to manage keys, revocable', async () => {
  const minted = await call('POST', '/api/actions/keys', SESSION, { label: 'Tasker on S23+' });
  assert.equal(minted.status, 201);
  const token = minted.body.token as string;
  assert.match(token, /^tak1\./);
  const listed = await call('GET', '/api/actions/keys', SESSION);
  assert.ok(!JSON.stringify(listed.body).includes(token.split('.')[2]));
  assert.ok(!readFileSync(path.join(stateDir, 'action-keys.json'), 'utf8').includes(token.split('.')[2]));

  const catalog = await call('GET', '/api/actions', token);
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body.principal.kind, 'key');
  assert.equal(catalog.body.actions.find((row: any) => row.id === 'gate.btzet').permitted, false);
  const light = await call('POST', '/api/actions/light.living-room.off/run', token, { source: 'tasker' });
  assert.equal(light.status, 200);
  const gate = await call('POST', '/api/actions/gate.btzet/run', token, { confirm: true });
  assert.equal(gate.status, 403);
  assert.equal(gateCalls.filter(g => g === 'btzet').length, 0);
  // A key can never widen itself or read the audit trail.
  assert.equal((await call('GET', '/api/actions/keys', token)).status, 401);
  assert.equal((await call('POST', '/api/actions/keys', token, { label: 'escalate', gates: 'all' })).status, 401);
  assert.equal((await call('POST', `/api/actions/keys/${minted.body.key.id}`, token, { gates: 'all' })).status, 401);
  assert.equal((await call('GET', '/api/actions/audit', token)).status, 401);
  // The run another principal started is invisible to the key.
  assert.equal((await call('GET', '/api/actions/runs/route-idem-0001', token)).status, 404);

  const audit = await call('GET', '/api/actions/audit?limit=20', SESSION);
  assert.ok(audit.body.entries.some((row: any) => row.actionId === 'light.living-room.off' && row.source === 'tasker' && row.principal.startsWith('key:')));
  assert.ok(audit.body.entries.some((row: any) => row.actionId === 'gate.btzet' && row.outcome === 'refused' && row.http === 403));
  assert.ok(audit.body.entries.some((row: any) => row.actionId === 'keys.mint'));
  assert.ok(!JSON.stringify(audit.body).includes(token.split('.')[2]), 'the audit never holds a secret');

  const revoked = await call('DELETE', `/api/actions/keys/${minted.body.key.id}`, SESSION);
  assert.equal(revoked.status, 200);
  assert.equal((await call('GET', '/api/actions', token)).status, 401);
  // The POST spelling revokes too, and a revoked id cannot be revoked twice.
  const other = await call('POST', '/api/actions/keys', SESSION, { label: 'second' });
  assert.equal((await call('POST', `/api/actions/keys/${other.body.key.id}/revoke`, SESSION, {})).status, 200);
  assert.equal((await call('GET', '/api/actions', other.body.token)).status, 401);
  assert.equal((await call('POST', `/api/actions/keys/${other.body.key.id}/revoke`, SESSION, {})).status, 404);
});

test('a gate key with the tracked near-home rule follows the phone the helm has seen', async () => {
  const minted = await call('POST', '/api/actions/keys', SESSION, { label: 'Arrive home', gates: ['btzet'] });
  const token = minted.body.token as string;
  assert.equal(minted.body.key.nearHome, 'tracked');
  const noHome = await call('POST', '/api/actions/gate.btzet/run', token, { confirm: true });
  assert.equal(noHome.status, 403);
  assert.match(noHome.body.error, /no home location/);
  tracked = { deviceId: 'phone-1', latitude: 32.794, longitude: 34.989, accuracy: 12, at: Date.now() - 20_000 };
  const set = await call('POST', '/api/actions/settings', SESSION, { homeFromTracked: { radiusMeters: 250 } });
  assert.equal(set.status, 200);
  assert.equal(set.body.settings.home.radiusMeters, 250);
  assert.equal(set.body.tracked.distanceFromHomeMeters, 0);
  // A client-supplied location never satisfies "tracked".
  tracked = { ...tracked, latitude: 32.08, longitude: 34.78 };
  const far = await call('POST', '/api/actions/gate.btzet/run', token, { confirm: true, location: { latitude: 32.794, longitude: 34.989, accuracy: 5, at: Date.now() } });
  assert.equal(far.status, 403);
  assert.match(far.body.error, /from home/);
  tracked = { ...tracked, latitude: 32.7941, longitude: 34.9891 };
  const near = await call('POST', '/api/actions/gate.btzet/run', token, { confirm: true });
  assert.equal(near.status, 200);
  assert.equal(gateCalls.at(-1), 'btzet');
  const second = await call('POST', '/api/actions/gate.btzet/run', token, { confirm: true });
  assert.equal(second.status, 200, 'the fake opener has no cooldown; budget is 6/hour by default');
  for (let i = 0; i < 5; i++) await call('POST', '/api/actions/gate.btzet/run', token, { confirm: true });
  const over = await call('POST', '/api/actions/gate.btzet/run', token, { confirm: true });
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get('retry-after')) > 0);
});

test('settings validate input and stay session-only', async () => {
  assert.equal((await call('POST', '/api/actions/settings', SESSION, { home: { latitude: 500, longitude: 0 } })).status, 400);
  assert.equal((await call('POST', '/api/actions/settings', SESSION, { unattendedSessionGatesNearHome: 'maybe' })).status, 400);
  const ok = await call('POST', '/api/actions/settings', SESSION, { unattendedSessionGatesNearHome: 'reported' });
  assert.equal(ok.body.settings.unattendedSessionGatesNearHome, 'reported');
  tracked = null;
  assert.equal((await call('POST', '/api/actions/settings', SESSION, { homeFromTracked: {} })).status, 409);
});

test('a cookie session cannot confirm a gate through the query string (no form-post CSRF)', async () => {
  const before = gateCalls.length;
  const form = await fetch(`${base}/api/actions/gate.trio/run?confirm=true`, {
    method: 'POST', headers: { cookie: `tiller_session=${SESSION}`, 'content-type': 'application/x-www-form-urlencoded' }, body: 'x=1' });
  assert.equal(form.status, 400);
  assert.match(((await form.json()) as { error: string }).error, /confirm/);
  assert.equal(gateCalls.length, before, 'nothing reached the opener');
  const json = await fetch(`${base}/api/actions/gate.trio/run`, {
    method: 'POST', headers: { cookie: `tiller_session=${SESSION}`, 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
  assert.equal(json.status, 200, 'the web client confirms in JSON');
  assert.equal(gateCalls.length, before + 1);
});
