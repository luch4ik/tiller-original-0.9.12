import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { acState, homeAcRouter, validAcCommand } from './homeAc.js';

const state = { device_id: '0000000000000000000016', power: 'on', mode: 'cool', temp: 22, fan: 'high', updated: '2026-10-06T04:51:08', timers: [], readback: false };

async function serve(fetcher: typeof fetch, run: (base: string) => Promise<void>, url = 'http://bridge.test') {
  const app = express();
  app.use(express.json());
  app.use('/ac', homeAcRouter(url, fetcher));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/ac`); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('AC commands accept the acctl vocabulary and nothing else', () => {
  for (const good of [{ action: 'on' }, { action: 'on', temp: 23, mode: 'cool', fan: 'low' }, { action: 'off' }, { action: 'set', temp: 16 },
    { action: 'sync', power: 'off' }, { action: 'timer', timer: 'off', minutes: 120 }, { action: 'timer', timer: 'on', minutes: 30, temp: 22 },
    { action: 'timer', timer: 'cancel' }, { action: 'toggle' }]) {
    assert.equal(validAcCommand(good), true, JSON.stringify(good));
  }
  for (const bad of [{ action: 'set', temp: 31 }, { action: 'set', temp: 22.5 }, { action: 'set', mode: 'turbo; reboot' }, { action: 'off', temp: 22 },
    { action: 'sync', power: 'maybe' }, { action: 'timer', timer: 'off', minutes: 0 }, { action: 'timer', timer: 'off', minutes: 2000 },
    { action: 'timer', timer: 'off', minutes: 10, temp: 22 }, { action: 'on', raw: 'C160204E0000' }, { action: 'reboot' }, [], null]) {
    assert.equal(validAcCommand(bad), false, JSON.stringify(bad));
  }
});

test('AC state is remembered, never a readback, and rejects garbage', () => {
  const result = acState({ ...state, readback: true, token: 'x' });
  assert.equal(result.readback, false);
  assert.equal('token' in result, false);
  assert.equal(acState({ ...state, power: 'weird' }).power, 'unknown');
  assert.throws(() => acState({ ...state, temp: 40 }));
  assert.throws(() => acState({ ...state, mode: 'turbo' }));
});

test('AC router forwards one validated command and returns the new state', async () => {
  const calls: unknown[] = [];
  const fetcher = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { calls.push(JSON.parse(String(init.body))); return Response.json({ ok: true, result: 'on cool 23°C fan low', state: { ...state, temp: 23, fan: 'low' } }); }
    return Response.json(state);
  }) as typeof fetch;
  await serve(fetcher, async base => {
    const got = await fetch(base);
    assert.equal(got.status, 200);
    assert.equal((await got.json()).temp, 22);
    const sent = await post(base, { action: 'on', temp: 23, fan: 'low' });
    assert.equal(sent.status, 200);
    const body = await sent.json();
    assert.equal(body.state.temp, 23);
    assert.equal(body.physicalVerified, false);
    assert.equal((await post(base, { action: 'set', temp: 99 })).status, 400);
  });
  assert.deepEqual(calls, [{ action: 'on', temp: 23, fan: 'low' }]);
});

test('AC router reports bridge failure without claiming success', async () => {
  const fetcher = (async () => Response.json({ error: 'gateway did not ack' }, { status: 502 })) as typeof fetch;
  await serve(fetcher, async base => {
    const sent = await post(base, { action: 'off' });
    assert.equal(sent.status, 502);
    assert.match((await sent.json()).error, /not confirmed/);
    assert.equal((await fetch(base)).status, 502);
  });
  await serve(fetch, async base => { assert.equal((await fetch(base)).status, 503); }, '');
});

test('passes through how old the remembered state is, never claiming it is live', () => {
  const base = { power: 'on', mode: 'heat', temp: 27, fan: 'high', updated: '2026-11-09T19:52:01', timers: [] };
  const now = 1794678721000 + 19 * 86400_000;
  const stale = acState({ ...base, updatedAt: 1794678721000, stale: true, staleReason: 'Remembered state from Nov 9', ageS: 1 }, now);
  assert.equal(stale.stale, true);
  assert.equal(stale.ageS, 19 * 86400);               // recomputed at response time, not trusted from upstream
  assert.equal(stale.staleReason, 'Remembered state from Nov 9');
  assert.equal(stale.readback, false);
  const v1 = acState(base, now);                      // an older bridge: no stale fields invented
  assert.equal('stale' in v1, false);
});
