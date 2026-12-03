import assert from 'node:assert/strict';
import test from 'node:test';
import { INITIAL, reduce } from './store.js';
import { phaseText, turnPhase, type PhaseInput } from './turnPhase.js';

const base: PhaseInput = {
  runState: 'running', activeTurnId: 'hermes-turn-1', submittedAt: null, turnStartedAt: 0, lastEventAt: 0,
  activeItemType: null, approvalPending: false, clarifyPending: false, stalled: null, stop: null, online: true, now: 0,
};

test('a silence the gateway still reports reads as still working, with Stop as the way out', () => {
  // 2026-10-23: compression plus six photo analyses streamed nothing for ten
  // minutes; the line said "the model may be stuck" and the helm killed it.
  const phase = turnPhase({ ...base, now: 200_000, stalled: { silentForMs: 180_000, at: 190_000, alive: true } });
  assert.deepEqual(phase, { kind: 'quiet', silentMs: 190_000, alive: true });
  assert.deepEqual(phaseText(phase!), {
    text: 'Still working · no updates for 3m 10s',
    stable: 'Still working — no recent updates',
  });
  // Without the gateway's word it is the old warning, unchanged.
  const stuck = turnPhase({ ...base, now: 200_000, stalled: { silentForMs: 180_000, at: 190_000, alive: false } });
  assert.deepEqual(stuck, { kind: 'quiet', silentMs: 190_000 });
  assert.equal(phaseText(stuck!)!.text, 'No updates for 3m 10s — the model may be stuck');
  const local = turnPhase({ ...base, now: 50_000 });
  assert.deepEqual(local, { kind: 'quiet', silentMs: 50_000 });
});

test('the helm\'s stall report carries the gateway\'s word on the run into the store', () => {
  const open = { ...INITIAL, threadId: 'hermes-a', runState: 'running' as const, activeTurnId: 'hermes-turn-1' };
  const stalled = (alive?: boolean) => reduce(open, { t: 'events', now: 5_000, events: [{
    seq: 1, method: 'tiller/turnStalled',
    params: { threadId: 'hermes-a', turnId: 'hermes-turn-1', silentForMs: 180_000, ...(alive === undefined ? {} : { alive }) },
  }] }).stalled;
  assert.deepEqual(stalled(true), { turnId: 'hermes-turn-1', silentForMs: 180_000, at: 5_000, alive: true });
  assert.deepEqual(stalled(false), { turnId: 'hermes-turn-1', silentForMs: 180_000, at: 5_000, alive: false });
  // An older helm says nothing about the run: no claim either way.
  assert.deepEqual(stalled(), { turnId: 'hermes-turn-1', silentForMs: 180_000, at: 5_000 });
});
