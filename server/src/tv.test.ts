import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { tvRouter, tvSnapshot, validTvCommand } from './tv.js';
const command = { command: 'volume', value: 12, request_id: 'tv-request-000000001' };
const snapshot = () => ({ id: 'samsung-tv', readback: true, observedAt: Date.now(), available: true, power: 'on', volume: 12, muted: false, commands: [{ id: 'volume', label: 'Volume', group: 'volume', value: { type: 'integer', min: 0, max: 100 } }] });
test('TV accepts explicit bounded commands without arbitrary hosts or toggles', () => {
  for (const body of [command, { ...command, command: 'mute', value: false }, { command: 'up', request_id: command.request_id }]) assert.equal(validTvCommand(body), true);
  for (const body of [{ ...command, value: -1 }, { ...command, value: true }, { ...command, value: 101 }, { ...command, host: 'evil' }, { ...command, command: 'toggle' }, { ...command, command: 'up' }]) assert.equal(validTvCommand(body), false);
});
test('TV status fails closed on stale capabilities and strips secrets', () => {
  assert.equal('token' in tvSnapshot({ ...snapshot(), token: 'secret' }), false);
  assert.deepEqual(tvSnapshot({ ...snapshot(), available: false }).commands, []);
  for (const bad of [{ ...snapshot(), observedAt: Date.now() - 130000 }, { ...snapshot(), readback: false }, { ...snapshot(), commands: [{ id: 'toggle', label: 'Toggle', group: 'power' }] }, { ...snapshot(), volume: 101 }]) assert.throws(() => tvSnapshot(bad));
});
test('TV delivery deduplicates successes and uncertain failures, rejects mismatched acknowledgements', async () => {
  for (const mode of ['ok', 'timeout', 'wrong-id']) {
    let calls = 0;
    const app = express(); app.use(express.json()); app.use('/tv', tvRouter('http://bridge.test', async (_url, options) => {
      calls++; if (mode === 'timeout') throw new Error('uncertain');
      const sent = JSON.parse(String(options?.body));
      return Response.json({ ...sent, request_id: mode === 'wrong-id' ? 'wrong' : sent.request_id, ok: true, status: 'command-accepted' });
    }));
    const server = app.listen(0, '127.0.0.1'); await new Promise<void>(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tv`;
    const post = (body: unknown) => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      for (let i = 0; i < 2; i++) assert.equal((await post(command)).status, mode === 'ok' ? 200 : 502);
      assert.equal(calls, 1);
      assert.equal((await post({ ...command, value: 13 })).status, 409);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }
});
