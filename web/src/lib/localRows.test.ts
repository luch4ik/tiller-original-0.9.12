import assert from 'node:assert/strict';
import test from 'node:test';
import { INITIAL, reduce } from './store.js';

test('a Hermes re-read keeps this device\'s /img and ! rows, each where it was', () => {
  // Live: one exchange, then a /img result and a `!` command, then a second
  // exchange still streaming under its own ids.
  const open = { ...INITIAL, threadId: 'hermes-a' };
  const first = reduce(open, { t: 'hydrate', threadId: 'hermes-a', authoritative: true, cwd: null, name: null, items: [
    { id: 'hist-user-1', type: 'userMessage', content: [{ type: 'text', text: 'draw a fox' }] },
    { id: 'hist-msg-2', type: 'agentMessage', text: 'Here is a plan.' },
  ] } as any);
  let state = reduce(first, { t: 'push', item: { type: 'tiller/gen', id: 'gen-1', kind: 'image', prompt: 'a fox', status: 'done', path: '/gen/fox.png' } } as any);
  state = reduce(state, { t: 'push', item: { type: 'tiller/term', id: 'term-1', command: 'ls', output: 'a b', exitCode: 0 } } as any);
  state = reduce(state, { t: 'events', events: [
    { seq: 1, method: 'item/completed', params: { threadId: 'hermes-a', turnId: 'hermes-turn-c2', item: { type: 'userMessage', id: 'hermes-user-c2', clientId: 'c2', content: [{ type: 'text', text: 'thanks' }] } } },
    { seq: 2, method: 'item/completed', params: { threadId: 'hermes-a', turnId: 'hermes-turn-c2', item: { type: 'agentMessage', id: 'hermes-msg-run2', text: 'Anytime.' } } },
  ] });
  // The gateway's history renames every streamed row and knows nothing of gen-1/term-1.
  const reread = reduce(state, { t: 'hydrate', threadId: 'hermes-a', authoritative: true, running: false, cwd: null, name: null, items: [
    { id: 'hist-user-1', type: 'userMessage', content: [{ type: 'text', text: 'draw a fox' }] },
    { id: 'hist-msg-2', type: 'agentMessage', text: 'Here is a plan.' },
    { id: 'hist-user-3', type: 'userMessage', content: [{ type: 'text', text: 'thanks' }] },
    { id: 'hist-msg-4', type: 'agentMessage', text: 'Anytime.' },
  ] } as any);
  assert.deepEqual(reread.items.map((item) => item.id), ['hist-user-1', 'hist-msg-2', 'gen-1', 'term-1', 'hist-user-3', 'hist-msg-4']);
  assert.equal(reread.pos['gen-1'], 2);
  // And again: a second re-read changes nothing.
  const again = reduce(reread, { t: 'hydrate', threadId: 'hermes-a', authoritative: true, running: false, cwd: null, name: null, items: [
    { id: 'hist-user-1', type: 'userMessage', content: [{ type: 'text', text: 'draw a fox' }] },
    { id: 'hist-msg-2', type: 'agentMessage', text: 'Here is a plan.' },
    { id: 'hist-user-3', type: 'userMessage', content: [{ type: 'text', text: 'thanks' }] },
    { id: 'hist-msg-4', type: 'agentMessage', text: 'Anytime.' },
  ] } as any);
  assert.deepEqual(again.items.map((item) => item.id), ['hist-user-1', 'hist-msg-2', 'gen-1', 'term-1', 'hist-user-3', 'hist-msg-4']);
});
