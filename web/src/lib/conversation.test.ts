import assert from 'node:assert/strict';
import test from 'node:test';
import { INITIAL, reduce } from './store.js';

test('adopting a lazily started thread id keeps the conversation key; reset and open bump it', () => {
  const fresh = reduce(INITIAL, { t: 'reset', cwd: null });
  assert.equal(fresh.conversation, 1);
  const typed = reduce(fresh, { t: 'push', item: { type: 'userMessage', id: 'local-1', content: [] } as never });
  const adopted = reduce(typed, { t: 'adopt', threadId: 'codex-abc' });
  assert.equal(adopted.conversation, 1, 'the stream keeps its mount across the first send');
  assert.equal(adopted.threadId, 'codex-abc');
  const opened = reduce(adopted, { t: 'hydrating', threadId: 'codex-other' });
  assert.equal(opened.conversation, 2);
});

test('a batch of deltas copies items once and never mutates the previous state', () => {
  let state = reduce(INITIAL, { t: 'adopt', threadId: 't1' });
  state = reduce(state, {
    t: 'events',
    events: [{ seq: 1, method: 'item/started', params: { threadId: 't1', turnId: 'turn', item: { id: 'a', type: 'agentMessage', text: '' } } }],
  } as never);
  const before = state.items;
  const beforeText = (before[0] as any).text;
  const deltas = Array.from({ length: 50 }, (_, i) => ({
    seq: 2 + i, method: 'item/agentMessage/delta', params: { threadId: 't1', itemId: 'a', delta: 'x' },
  }));
  const after = reduce(state, { t: 'events', events: deltas } as never);
  assert.equal((after.items[0] as any).text, 'x'.repeat(50));
  assert.notEqual(after.items, before, 'a new array is returned');
  assert.equal((before[0] as any).text, beforeText, 'the escaped array was not mutated');
  const again = reduce(after, { t: 'events', events: [deltas[0]] } as never);
  assert.notEqual(again.items, after.items, 'each reduce call owns its own copy');
  assert.equal((after.items[0] as any).text, 'x'.repeat(50));
});
