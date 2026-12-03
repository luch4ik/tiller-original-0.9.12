import assert from 'node:assert/strict';
import test from 'node:test';
import { GATES, createGateOpener, isGateId, isGateRequest, gateHost, gateInvocation, resolveGate } from './palgate.js';

test('gate transport defaults to migrated VPS and preserves explicit overrides', () => {
  assert.equal(gateHost({}), 'omc-luchik');
  assert.equal(gateHost({ TILLER_GATE_HOST: '  ' }), 'omc-luchik');
  assert.equal(gateHost({ TILLER_GATE_HOST: ' test-gate-host ' }), 'test-gate-host');
});
test('local gate transport uses only the fixed gate and output without SSH', () => {
  assert.deepEqual(gateInvocation('btzet', 'local'), ['palgate', ['open', 'btzet', '1']]);
  assert.deepEqual(gateInvocation('shlomi', 'local'), ['palgate', ['open', 'shlomi', '1']]);
  assert.equal(gateInvocation('btzet', 'gate-host')[0], 'ssh');
  assert.throws(() => gateInvocation('btzet; whoami' as never, 'local'), /Unknown gate/);
});

test('gate duplicates share one command and cooldown prevents accidental repeats', async () => {
  let calls = 0, now = 0;
  let finish!: () => void;
  const open = createGateOpener(() => { calls++; return new Promise<void>(resolve => { finish = resolve; }); }, () => now);
  const a = open(), b = open();
  assert.equal(calls, 1);
  finish();
  assert.deepEqual(await a, { status: 'command-accepted', gate: 'btzet' });
  assert.deepEqual(await b, await a);
  await assert.rejects(open(), /Wait before trying again/);
  now = 15001;
  const c = open(); finish(); await c;
  assert.equal(calls, 2);
});

test('gate timeout has unknown physical outcome, sanitizes errors and never retries', async () => {
  let calls = 0;
  const open = createGateOpener(async () => { calls++; throw new Error('private provider response'); });
  await assert.rejects(open(), /Physical state is unknown; no automatic retry/);
  await assert.rejects(open(), /Wait before trying again/);
  assert.equal(calls, 1);
});

test('each gate has its own command and cooldown; unknown gates are refused', async () => {
  const seen: string[] = [];
  let now = 0;
  const open = createGateOpener(async (gate) => { seen.push(gate); }, () => now);
  assert.deepEqual(await open('shlomi'), { status: 'command-accepted', gate: 'shlomi' });
  // A different gate is not throttled by the first one.
  assert.deepEqual(await open('btzet'), { status: 'command-accepted', gate: 'btzet' });
  await assert.rejects(open('shlomi'), /Wait before trying again/);
  await assert.rejects(open('road' as never), /Unknown gate/);
  assert.deepEqual(seen, ['shlomi', 'btzet']);
  assert.equal(GATES.shlomi.command, 'palgate open shlomi 1');
  assert.equal(GATES.trio.command, 'palgate open trio 1');
  assert.equal(isGateId('shlomi'), true);
  assert.equal(isGateId('trio'), true);
  assert.equal(isGateId('../x'), false);
});

test('auto routes by the owner clock: 07:00-14:59 third gate, otherwise main', () => {
  // Jerusalem is UTC+3 in summer (IDT); hour boundaries expressed in UTC.
  const at = (utcHour: number, utcMin = 0) => new Date(Date.UTC(2026, 7, 5, utcHour, utcMin));
  assert.equal(resolveGate('auto', at(3)), 'btzet');   // 06:00 local
  assert.equal(resolveGate('auto', at(4)), 'trio');    // 07:00 local
  assert.equal(resolveGate('auto', at(11, 59)), 'trio'); // 14:59 local
  assert.equal(resolveGate('auto', at(12)), 'btzet');  // 15:00 local
  assert.equal(resolveGate('auto', at(21)), 'btzet');  // 00:00 local
  assert.equal(resolveGate('shlomi'), 'shlomi');
  assert.equal(resolveGate('trio'), 'trio');
  assert.equal(isGateRequest('auto'), true);
  assert.equal(isGateRequest('bogus'), false);
});
