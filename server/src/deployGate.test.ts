import assert from 'node:assert/strict';
import test from 'node:test';
import { DeployGate } from './deployGate.js';

test('deployment excludes pending RPCs, active work, and new requests during activation', async () => {
  let time = 1;
  const gate = new DeployGate(() => time);
  let release!: () => void;
  const call = gate.run(() => new Promise<void>(resolve => { release = resolve; }));
  assert.equal(gate.inFlight, 1);
  assert.equal(gate.prepare(false), false);
  release(); await call;
  assert.equal(gate.prepare(true), false);
  assert.equal(gate.prepare(false), true);
  await assert.rejects(gate.run(async () => 'no'), /activating an update/);
  time += 60_001;
  assert.equal(await gate.run(async () => 'recovered'), 'recovered');
  await assert.rejects(gate.run(async () => { throw new Error('failure'); }), /failure/);
  assert.equal(gate.inFlight, 0);
});

test('a draining helm answers 503 draining, retryable, through the shared error dialect', async () => {
  const { errorResponse } = await import('./httpError.js');
  let time = 1;
  const gate = new DeployGate(() => time);
  assert.equal(gate.prepare(false), true);
  const refusal = await gate.run(async () => 'no').catch((error: unknown) => error);
  assert.deepEqual(errorResponse(refusal), {
    status: 503,
    body: { error: 'Tiller is activating an update. Please retry in a few seconds.', code: 'draining', retryable: true },
  });
});
