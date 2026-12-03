import assert from 'node:assert/strict';
import test from 'node:test';
import { INITIAL, reduce } from './store.js';
import { formatWorkedTime, turnElapsedMs } from './turnTiming.js';

test('worked time uses whole seconds and omits zero seconds after minutes', () => {
  for (const [ms, label] of [[0, '0 s'], [8999, '8 s'], [59_999, '59 s'], [60_000, '1 min'], [72_000, '1 min 12 s'], [180_000, '3 min'], [3_600_000, '60 min']] as const) {
    assert.equal(formatWorkedTime(ms), label);
  }
});

test('server duration wins, including zero; missing or invalid duration uses the local start', () => {
  assert.equal(turnElapsedMs(8000, 1000, 73_000), 8000);
  assert.equal(turnElapsedMs(0, 1000, 73_000), 0);
  for (const missing of [undefined, null, -1, NaN, Infinity, '8000']) {
    assert.equal(turnElapsedMs(missing, 1000, 73_000), 72_000);
  }
  assert.equal(turnElapsedMs(undefined, null, 73_000), null);
  assert.equal(turnElapsedMs(undefined, 80_000, 73_000), 0);
});

test('completion stores authoritative timing without requiring model provenance', () => {
  for (const elapsedMs of [0, 8000]) {
    const state = reduce({ ...INITIAL, threadId: 't', activeTurnId: 'one', turnStartedAt: 1 }, {
      t: 'events', events: [{ seq: 1, method: 'turn/completed', params: { threadId: 't', turn: { id: 'one', elapsedMs } } }],
    });
    assert.deepEqual(state.turnMeta.one, { model: null, provider: null, elapsedMs });
    assert.equal(state.turnStartedAt, null);
  }
});

test('an older server uses the local start before completion clears it', (t) => {
  t.mock.method(Date, 'now', () => 73_000);
  const state = reduce({ ...INITIAL, threadId: 't', turnStartedAt: 1000 }, {
    t: 'events', events: [{ seq: 1, method: 'turn/completed', params: { threadId: 't', turn: { id: 'one', model: 'm', provider: 'hermes' } } }],
  });
  assert.deepEqual(state.turnMeta.one, { model: 'm', provider: 'hermes', elapsedMs: 72_000 });
  assert.equal(state.turnStartedAt, null);
  const replayed = reduce(state, {
    t: 'events', events: [{ seq: 2, method: 'turn/completed', params: { threadId: 't', turn: { id: 'one' } } }],
  });
  assert.deepEqual(replayed.turnMeta.one, state.turnMeta.one);
});

test('durations stay with each turn, reject foreign events, and clear on reset', () => {
  const first = reduce({ ...INITIAL, threadId: 't' }, {
    t: 'events', events: [{ seq: 1, method: 'turn/completed', params: { threadId: 't', turn: { id: 'one', elapsedMs: 8000 } } }],
  });
  const second = reduce(first, {
    t: 'events', events: [{ seq: 2, method: 'turn/completed', params: { threadId: 't', turn: { id: 'two', elapsedMs: 72_000 } } }],
  });
  assert.equal(second.turnMeta.one.elapsedMs, 8000);
  assert.equal(second.turnMeta.two.elapsedMs, 72_000);
  const foreign = reduce(second, {
    t: 'events', events: [{ seq: 3, method: 'turn/completed', params: { threadId: 'other', turn: { id: 'one', elapsedMs: 1 } } }],
  });
  assert.equal(foreign, second);
  assert.deepEqual(reduce(second, { t: 'reset', cwd: null }).turnMeta, {});
});
