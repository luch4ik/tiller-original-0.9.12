/**
 * Run state that survives lost events (2026-10-24 audit, findings 3 and 5): a turn whose
 * `turn/started` (or end) fell into a stream gap must not stay "running", Retry must not ask an
 * answered question again, and a re-read's run verdict reaches Claude and Codex threads too.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { INITIAL, reduce, type HelmState } from './store';
import { deliveryStage } from './turns';
import { answeredHere, waitForTurn } from './useHelm';
import { resumeThread, threadRunStatus } from './client';

const threadId = 'codex-thread';
const ev = (seq: number, method: string, params: Record<string, unknown>) => ({ seq, method, params: { threadId, ...params } });
const events = (state: HelmState, ...list: ReturnType<typeof ev>[]) => reduce(state, { t: 'events', events: list });
const ask = (id: string, text: string) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] });
const sent = (text: string, id = 'local-c1') => reduce({ ...INITIAL, threadId }, { t: 'push', item: ask(id, text) });

test('a turn whose turn/started was lost still ends the run, and claims its message', () => {
  let state = sent('fix the build');
  assert.equal(state.runState, 'running');
  assert.notEqual(state.submittedAt, null);
  // The stream dropped across turn/started; the reply's items name their turn.
  state = events(state,
    ev(2, 'item/started', { turnId: 'T', item: { id: 'a1', type: 'agentMessage', text: '' } }),
    ev(3, 'item/completed', { turnId: 'T', item: { id: 'a1', type: 'agentMessage', text: 'Fixed.' } }),
    ev(4, 'turn/completed', { turn: { id: 'T', status: 'completed' } }),
  );
  assert.equal(state.runState, 'idle', '"Working…" does not stay up for good');
  assert.equal(state.submittedAt, null);
  const row = state.items.find(item => item.id === 'local-c1')!;
  assert.equal(row._turnId, 'T');
  assert.equal(deliveryStage(row, state), 'done', 'not "failed · retry" over its own reply');
});

test('the late end of a stopped turn still does not settle the send waiting after it', () => {
  let state: HelmState = { ...INITIAL, threadId, runState: 'running', activeTurnId: 'A', items: [
    { ...ask('u-a', 'first'), _turnId: 'A' }, { id: 'a-a', type: 'agentMessage', text: 'Half', _turnId: 'A' },
  ] };
  state = { ...state, pos: { 'u-a': 0, 'a-a': 1 } };
  state = reduce(state, { t: 'markStopped' });
  state = reduce(state, { t: 'push', item: ask('local-c2', 'second') });
  state = events(state, ev(5, 'turn/completed', { turn: { id: 'A', status: 'interrupted' } }));
  assert.equal(state.runState, 'running', 'the new send keeps waiting for its own turn');
  assert.notEqual(state.submittedAt, null);
  assert.equal(state.items.find(item => item.id === 'local-c2')!._turnId, undefined);

  // …nor the end of another turn while the next one runs.
  state = events(state, ev(6, 'turn/started', { turn: { id: 'B' } }), ev(7, 'turn/completed', { turn: { id: 'A', status: 'failed', error: { message: 'old' } } }));
  assert.equal(state.runState, 'running');
  assert.equal(state.activeTurnId, 'B');
  assert.equal(state.notice, null, "an earlier turn's failure is not the open run's notice");
  state = events(state, ev(8, 'turn/completed', { turn: { id: 'B', status: 'completed' } }));
  assert.equal(state.runState, 'idle');
});

test("the turn/start reply names the turn when its turn/started never arrives", () => {
  let state: HelmState = { ...INITIAL, threadId, items: [ask('local-old', 'an older failed send')], pos: { 'local-old': 0 } };
  state = reduce(state, { t: 'push', item: ask('local-c3', 'go') });
  state = reduce(state, { t: 'turnAccepted', turnId: 'T3' });
  assert.equal(state.activeTurnId, 'T3', 'Stop, steer and Retry have a turn to address');
  assert.equal(state.submittedAt, null);
  assert.equal(state.items.find(item => item.id === 'local-c3')!._turnId, 'T3');
  // The event arriving after the reply claims no second, older row.
  state = events(state, ev(9, 'turn/started', { turn: { id: 'T3' } }));
  assert.equal(state.items.find(item => item.id === 'local-old')!._turnId, undefined);

  // A reply that loses the race to the turn's own end leaves the run ended.
  let raced = sent('quick', 'local-c4');
  raced = events(raced,
    ev(10, 'item/completed', { turnId: 'T4', item: { id: 'a4', type: 'agentMessage', text: 'Done.' } }),
    ev(11, 'turn/completed', { turn: { id: 'T4', status: 'completed' } }),
  );
  assert.equal(raced.runState, 'idle');
  assert.equal(reduce(raced, { t: 'turnAccepted', turnId: 'T4' }).runState, 'idle');
});

test('a re-read after the helm took the send may settle it; one asked for before may not', () => {
  // Hermes names no turn in its reply: the acceptance alone is recorded.
  let state = reduce(sent('hello'), { t: 'turnAccepted', turnId: null, now: 1_000 });
  assert.equal(state.acceptedAt, 1_000);
  const before = reduce(state, { t: 'hydrate', threadId, items: [], cwd: null, name: null, running: false, requestedAt: 900, now: 1_100 });
  assert.equal(before.runState, 'running', 'a snapshot older than the acceptance proves nothing');
  const after = reduce(state, { t: 'hydrate', threadId, items: [], cwd: null, name: null, running: false, requestedAt: 2_000, now: 2_100 });
  assert.equal(after.runState, 'idle', 'both turn events fell into the gap: the helm says it is over');
  assert.equal(after.submittedAt, null);
  // An unaccepted send still outranks every snapshot.
  state = sent('again');
  assert.equal(reduce(state, { t: 'hydrate', threadId, items: [], cwd: null, name: null, running: false, requestedAt: 5_000, now: 5_000 }).runState, 'running');
});

test('Retry knows an answered question: the turn this tab saw complete', () => {
  let state = sent('what is 2+2');
  state = events(state,
    ev(2, 'item/completed', { turnId: 'T', item: { id: 'a1', type: 'agentMessage', text: '4' } }),
    ev(3, 'turn/completed', { turn: { id: 'T', status: 'completed' } }),
  );
  assert.equal(answeredHere(state, 'local-c1'), true);
  // A snapshot's statuses alone are not proof (Claude files a running turn as completed).
  const hydrated: Pick<HelmState, 'items' | 'turnMeta'> = { turnMeta: {}, items: [
    { ...ask('u1', 'still going?'), _turnId: 'H', _turnStatus: 'completed' },
  ] };
  assert.equal(answeredHere(hydrated, 'u1'), false);
  const failed = events(sent('break it'), ev(4, 'item/completed', { turnId: 'F', item: { id: 'a2', type: 'agentMessage', text: '' } }), ev(5, 'turn/completed', { turn: { id: 'F', status: 'failed', error: { message: 'boom' } } }));
  assert.equal(answeredHere(failed, 'local-c1'), false, 'a failed turn is retried');
});

test('a Claude or Codex re-read that says the run is over settles a stuck run; one that says it runs adopts it', async () => {
  assert.deepEqual(threadRunStatus({ id: 'claude-x', running: false, activeTurnId: null, turns: [{ id: 'claude-x-turn-1', status: 'completed', items: [] }] }), { running: false, activeTurnId: null });
  assert.deepEqual(threadRunStatus({ id: 'claude-x', running: true, activeTurnId: 'claude-x-turn-2', turns: [] }), { running: true, activeTurnId: 'claude-x-turn-2', turnStartedAt: null });
  assert.deepEqual(threadRunStatus({ id: 'claude-x', turns: [] }), {}, 'an older helm that does not say leaves Claude alone');

  const original = globalThis.fetch;
  try {
    const id = 'claude-00000000-0000-4000-8000-000000000001';
    globalThis.fetch = async () => new Response(JSON.stringify({ result: { thread: {
      id, turns: [{ id: `${id}-turn-1`, status: 'completed', items: [ask('u', 'hi'), { id: 'a', type: 'agentMessage', text: 'hello' }] }],
      running: false, activeTurnId: null, readOnly: false,
    } } }));
    const history = await resumeThread(id);
    // The phone slept through turn/completed: the store still says running.
    const stuck: HelmState = { ...INITIAL, threadId: id, runState: 'running', activeTurnId: `${id}-turn-1`, turnStartedAt: 1 };
    const back = reduce(stuck, { t: 'hydrate', threadId: id, ...history });
    assert.equal(back.runState, 'idle');
    assert.equal(back.activeTurnId, null);
  } finally { globalThis.fetch = original; }
});

test('a follow-up typed during "Sending…" waits for its turn instead of vanishing', async () => {
  let state: HelmState = sent('long task');
  const read = () => state;
  const joined = waitForTurn(read, threadId, 2_000, 5);
  setTimeout(() => { state = reduce(state, { t: 'turnAccepted', turnId: 'T9' }); }, 20);
  assert.equal(await joined, 'T9', 'it joins the turn the send opens');

  let failed: HelmState = sent('doomed');
  const settledFirst = waitForTurn(() => failed, threadId, 2_000, 5);
  setTimeout(() => { failed = reduce(failed, { t: 'idle' }); }, 20);
  assert.equal(await settledFirst, null, 'the send failed: nothing to join, its bubble reports it');

  assert.equal(await waitForTurn(() => sent('never starts'), threadId, 30, 5), null, 'bounded');
  assert.equal(await waitForTurn(() => null, threadId, 2_000, 5), null, 'the conversation changed');
});
