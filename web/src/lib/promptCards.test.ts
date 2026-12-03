import assert from 'node:assert/strict';
import test from 'node:test';
import { INITIAL, reduce } from './store.js';

const event = (seq: number, method: string, params: Record<string, unknown>) => ({ seq, method, params });

test('a prompt announced again under a held id shows the helm\'s version, never the card it replaced', () => {
  // A helm restart reused an id: the phone still held "ls" when the new
  // process asked about "rm -rf build" under the same number.
  let state = reduce({ ...INITIAL, threadId: 'hermes-a' }, { t: 'events', now: 1, events: [
    event(1, 'tiller/approvalRequested', { id: 7_000_001, threadId: 'hermes-a', method: 'hermes/approval', params: { threadId: 'hermes-a', command: 'ls' } }),
    event(2, 'tiller/approvalRequested', { id: 7_000_002, threadId: 'hermes-a', method: 'hermes/approval', params: { threadId: 'hermes-a', command: 'pwd' } }),
  ] });
  const held = state.approvals;
  // The same announcement again (a replay) changes nothing.
  state = reduce(state, { t: 'events', now: 2, events: [
    event(3, 'tiller/approvalRequested', { id: 7_000_001, threadId: 'hermes-a', method: 'hermes/approval', params: { threadId: 'hermes-a', command: 'ls' } }),
  ] });
  assert.equal(state.approvals, held);
  state = reduce(state, { t: 'events', now: 3, events: [
    event(4, 'tiller/approvalRequested', { id: 7_000_001, threadId: 'hermes-a', method: 'hermes/approval', params: { threadId: 'hermes-a', command: 'rm -rf build' } }),
  ] });
  assert.deepEqual(state.approvals.map((a) => [a.id, (a.params as any).command]), [[7_000_001, 'rm -rf build'], [7_000_002, 'pwd']]);
  assert.equal(state.approvals[0].seenAt, 3, 'the replaced card is a new prompt');
});

test('a question announced again under a held id replaces the card in place', () => {
  let state = reduce({ ...INITIAL, threadId: 'hermes-a' }, { t: 'events', now: 1, events: [
    event(1, 'tiller/clarifyRequested', { id: 8_000_001, threadId: 'hermes-a', question: 'Which file?', choices: ['a.txt', 'b.txt'], multiSelect: false }),
  ] });
  state = reduce(state, { t: 'events', now: 2, events: [
    event(2, 'tiller/clarifyRequested', { id: 8_000_001, threadId: 'hermes-a', question: 'Delete the backups?', choices: ['Yes', 'No'], multiSelect: false }),
  ] });
  assert.equal(state.clarifies.length, 1);
  assert.equal(state.clarifies[0].question, 'Delete the backups?');
  assert.deepEqual(state.clarifies[0].choices, ['Yes', 'No']);
});
