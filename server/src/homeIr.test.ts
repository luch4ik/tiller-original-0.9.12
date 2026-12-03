import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { homeIrRouter, irSnapshot, validIrCommand } from './homeIr.js';

const deviceId = '000000000000000000000b';
const command = { device_id: deviceId, key: 'volup', request_id: 'ir-request-000000001' };
const snapshot = () => ({ observedAt: Date.now(), remotes: [{ id: deviceId, name: 'Audio', kind: 'audio', available: true, keys: ['volup', 'voldown', 'mute'] }] });
const accepted = () => Response.json({ ...command, ok: true, status: 'command-accepted' });

async function serve(fetcher: typeof fetch, run: (base: string) => Promise<void>, url = 'http://bridge.test') {
  const app = express();
  app.use(express.json());
  app.use('/ir', homeIrRouter(url, fetcher));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/ir`); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

const post = (url: string, body: unknown = command) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('IR input permits exactly one learned key, never raw codes, shell syntax, or repeats', () => {
  assert.equal(validIrCommand(command), true);
  assert.equal(validIrCommand({ ...command, key: 'volume+' }), true);
  for (const bad of [{ ...command, count: 20 }, { ...command, key: 'volup; reboot' }, { ...command, request_id: '' }, { ...command, device_id: '../owner' }, []]) {
    assert.equal(validIrCommand(bad), false);
  }
});

test('IR inventory strips backend fields and never implies physical readback', () => {
  const input = snapshot();
  const result = irSnapshot({ ...input, physicalVerified: true, token: 'not-for-client' });
  assert.equal(result.physicalVerified, false);
  assert.equal('token' in result, false);
  assert.equal(result.remotes[0].available, true);
  assert.equal(irSnapshot({ ...input, remotes: [{ ...input.remotes[0], control: 'climate', keys: [] }] }).remotes[0].control, 'climate');
  assert.equal(irSnapshot({ ...input, remotes: [{ ...input.remotes[0], control: 'untrusted' }] }).remotes[0].control, undefined);
  assert.throws(() => irSnapshot({ ...input, observedAt: Date.now() - 180_000 }));
  assert.throws(() => irSnapshot({ ...input, remotes: [...input.remotes, ...input.remotes] }));
  assert.equal(irSnapshot({ ...input, remotes: [{ ...input.remotes[0], keys: [] }] }).remotes[0].available, false);
});

test('reading IR capabilities never sends a command', async () => {
  await serve(async (url, options) => {
    assert.equal(url, 'http://bridge.test/ir');
    assert.equal(options?.method, undefined);
    return Response.json(snapshot());
  }, async base => {
    const response = await fetch(base);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).remotes.length, 1);
  });
});

test('IR commands coalesce duplicate request IDs but never different volume steps', async () => {
  let calls = 0;
  await serve(async (_url, options) => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 20));
    const body = JSON.parse(String(options?.body));
    return Response.json({ ...body, ok: true, status: 'command-accepted' });
  }, async base => {
    const responses = await Promise.all([post(base), post(base)]);
    assert.deepEqual(responses.map(response => response.status), [200, 200]);
    assert.equal(calls, 1);
    assert.equal((await post(base, { ...command, key: 'mute' })).status, 409);
    assert.equal((await post(base, { ...command, request_id: 'ir-request-000000002' })).status, 200);
    assert.equal(calls, 2);
  });
});

test('an uncertain IR delivery is never automatically sent again', async () => {
  let calls = 0;
  await serve(async () => { calls++; throw new Error('timeout after send'); }, async base => {
    assert.equal((await post(base)).status, 502);
    const response = await post(base);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /No automatic retry/);
    assert.equal(calls, 1);
  });
});

test('missing integration, invalid input and legacy acknowledgements cannot look successful', async () => {
  await serve(async () => accepted(), async base => {
    assert.equal((await post(base, { ...command, key: 'raw code' })).status, 400);
  });
  await serve(async () => Response.json({ ok: true }), async base => {
    assert.equal((await post(base)).status, 502);
  });
  await serve(async () => { throw Error('must not fetch'); }, async base => {
    assert.equal((await fetch(base)).status, 503);
    assert.equal((await post(base)).status, 503);
  }, '');
});
