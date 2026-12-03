import assert from 'node:assert/strict';
import test from 'node:test';
import { TurnTiming } from './turnTiming.js';

test('item timestamps belong to server receipt, before SSE replay', () => {
  const timing = new TurnTiming();
  const params: any = {threadId:'a', item:{id:'tool'}};
  timing.stamp('item/started', params, 0, 1000);
  assert.equal(params.item.updatedAtMs, 1000);
  assert.equal(params.item.completedAtMs, undefined);
  timing.stamp('item/completed', params, 0, 3000);
  assert.equal(params.item.completedAtMs, 3000);
  const delta: any = {threadId:'a',itemId:'tool',delta:'output'};
  timing.stamp('item/commandExecution/outputDelta', delta, 0, 2000);
  assert.equal(delta.activityAt, 2000);
});

test('all engines receive authoritative elapsed time, with independent thread clocks', () => {
  const timing = new TurnTiming();
  const threads = ['codex-thread', 'claude-thread', 'hermes-thread'];
  threads.forEach((threadId, i) => timing.stamp('turn/started', { threadId, turn: { id: 't1' } }, i * 1000));
  threads.forEach((threadId, i) => {
    const params = { threadId, turn: { id: 't1', status: 'completed', model: 'model', elapsedMs: 1 } };
    timing.stamp('turn/completed', params, 72_000);
    assert.equal(params.turn.elapsedMs, 72_000 - i * 1000);
    assert.equal(params.turn.model, 'model');
    assert.equal(JSON.parse(JSON.stringify(params)).turn.elapsedMs, 72_000 - i * 1000);
  });
});

test('activity and duplicate starts do not shorten the turn', () => {
  const timing = new TurnTiming();
  const params = { threadId: 't', turn: { id: 'one' } };
  timing.stamp('turn/started', params, 0);
  timing.stamp('item/completed', { threadId: 't', item: {} }, 3000);
  timing.stamp('turn/started', params, 5000);
  const done = { threadId: 't', turn: { id: 'one', elapsedMs: 0 } };
  timing.stamp('turn/completed', done, 8000);
  assert.equal(done.turn.elapsedMs, 8000);
});

test('failed and interrupted completions clear timing before the next turn', () => {
  const timing = new TurnTiming();
  for (const status of ['failed', 'interrupted', 'completed']) {
    timing.stamp('turn/started', { threadId: 't', turn: { id: status } }, 1000);
    const done = { threadId: 't', turn: { id: status, status, elapsedMs: 0 } };
    timing.stamp('turn/completed', done, 9000);
    assert.equal(done.turn.elapsedMs, 8000);
    timing.stamp('turn/completed', done, 50_000);
    assert.equal(done.turn.elapsedMs, 8000, 'replay retains the completed duration');
  }
});

test('a late completion cannot consume the next turn clock', () => {
  const timing = new TurnTiming();
  timing.stamp('turn/started', { threadId: 't', turn: { id: 'old' } }, 1000);
  timing.stamp('turn/started', { threadId: 't', turn: { id: 'new' } }, 2000);
  const old = { threadId: 't', turn: { id: 'old', elapsedMs: 500 } };
  timing.stamp('turn/completed', old, 3000);
  assert.equal(old.turn.elapsedMs, 500);
  const next = { threadId: 't', turn: { id: 'new', elapsedMs: 0 } };
  timing.stamp('turn/completed', next, 4000);
  assert.equal(next.turn.elapsedMs, 2000);
});

test('unknown start times remain absent and malformed events are ignored', () => {
  const timing = new TurnTiming();
  const params = { threadId: 't', turn: { id: 'adopted' } };
  timing.stamp('turn/completed', params, 8000);
  assert.equal('elapsedMs' in params.turn, false);
  timing.stamp('turn/completed', null);
  timing.stamp('turn/started', { threadId: 't' });
});
