import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryStage, failedUserRow, foldSteps, groupTurns, retryTextFor, stepDuration, stepState, summarizeSteps, turnOutcome } from './turns.js';

test('turn grouping keeps steering and tool chronology inside one turn', () => {
  const items = [
    { id: 'u', type: 'userMessage' }, { id: 'tool', type: 'commandExecution' },
    { id: 'steer', type: 'userMessage', steered: true }, { id: 'a', type: 'agentMessage' },
    { id: 'next', type: 'userMessage' },
  ];
  const groups = groupTurns(items);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].items.map(item => item.id), ['tool', 'steer', 'a']);
});

test('a turn keeps its key when the optimistic user row is swapped for its echo', () => {
  const before = groupTurns([{ id: 'local-c1', type: 'userMessage' }, { id: 'a', type: 'agentMessage' }]);
  const after = groupTurns([{ id: 'srv-9', type: 'userMessage', clientId: 'c1', localId: 'local-c1' }, { id: 'a', type: 'agentMessage' }]);
  assert.equal(after[0].id, before[0].id);
  assert.equal(after[0].user?.id, 'srv-9');
  // Hydrated history without a local twin keys on the durable id.
  assert.equal(groupTurns([{ id: 'srv-1', type: 'userMessage', clientId: 'c0' }])[0].id, 'srv-1');
});

test('text or successful tools do not invent a resolved turn', () => {
  const group = groupTurns([{ id: 'a', type: 'agentMessage', status: 'completed' }])[0];
  assert.equal(turnOutcome(group), '');
  group.items[0]._turnStatus = 'failed';
  assert.equal(turnOutcome(group), 'failed');
  group.items[0]._turnStatus = 'completed';
  assert.equal(turnOutcome(group), '');
});

test('retryTextFor resends the failed turn’s own message, not a steer or a later turn', () => {
  const items = [
    { id: 'u1', type: 'userMessage', _turnId: 'turn-1', content: [{ type: 'text', text: 'first ask' }] },
    { id: 'a1', type: 'agentMessage', _turnId: 'turn-1', text: 'ok' },
    { id: 'u2', type: 'userMessage', _turnId: 'turn-2', content: [{ type: 'text', text: 'second ask' }, { type: 'localImage', path: '/x.png' }] },
    { id: 's2', type: 'userMessage', _turnId: 'turn-2', steered: true, content: [{ type: 'text', text: 'also do this' }] },
    { id: 'u3', type: 'userMessage', _turnId: 'turn-3', content: [{ type: 'text', text: 'third ask' }] },
  ];
  assert.equal(retryTextFor(items, 'turn-2'), 'second ask');
  assert.equal(retryTextFor(items, 'turn-1'), 'first ask');
  // A live optimistic echo has no _turnId yet: fall back to the newest message.
  assert.equal(retryTextFor([{ id: 'local-c1', type: 'userMessage', content: [{ type: 'text', text: 'typed here' }] }], 'turn-9'), 'typed here');
  assert.equal(retryTextFor(items, undefined), 'third ask');
  assert.equal(retryTextFor([{ id: 'a', type: 'agentMessage', text: 'hi' }], 'turn-1'), null);
  assert.equal(retryTextFor([], 'turn-1'), null);
});

test('deliveryStage reads sending → sent → failed/done off the row and run state', () => {
  const running = { runState: 'running' as const, activeTurnId: 'turn-1' };
  const idle = { runState: 'idle' as const, activeTurnId: null };
  const user = (extra: Record<string, unknown>) => ({ type: 'userMessage', id: 'srv-1', ...extra });
  const local = (extra: Record<string, unknown> = {}) => ({ type: 'userMessage', id: 'local-c1', ...extra });

  const table: [Record<string, unknown>, typeof running | typeof idle, string][] = [
    // optimistic echo nobody has claimed yet
    [local(), running, 'sending'],
    // …and nothing is running any more: the send was refused
    [local(), idle, 'failed'],
    // claimed by turn/started
    [local({ _turnId: 'turn-1' }), running, 'sent'],
    [user({ _turnId: 'turn-1' }), running, 'sent'],
    // hydrated mid-turn
    [user({ _turnId: 'turn-1', _turnStatus: 'inProgress' }), idle, 'sent'],
    // verdicts
    [user({ _turnId: 'turn-1', _turnStatus: 'failed' }), idle, 'failed'],
    [local({ _turnId: 'turn-1', _turnStatus: 'failed' }), idle, 'failed'],
    [user({ _turnId: 'turn-1', _turnStatus: 'completed' }), idle, 'done'],
    [user({ _turnId: 'turn-1', _turnStatus: 'interrupted' }), idle, 'done'],
    [user({ _turnId: 'turn-1', _turnStatus: 'declined' }), idle, 'done'],
    // a live row whose turn died without a completion: local means born here
    [local({ _turnId: 'turn-1' }), idle, 'failed'],
    // an echoed row with no verdict is never called failed
    [user({ _turnId: 'turn-1' }), idle, 'done'],
    [user({}), idle, 'done'],
    [user({}), running, 'sent'],
    // steers and machine rows carry no stage
    [local({ steered: true }), running, 'done'],
    [{ type: 'agentMessage', id: 'a', _turnStatus: 'failed' }, idle, 'done'],
  ];
  for (const [item, state, expected] of table) {
    assert.equal(deliveryStage(item as any, state), expected, JSON.stringify([item, state]));
  }
});

test('failedUserRow prefers the notice’s turn, then the newest failed message, never a delivered one', () => {
  const idle = { runState: 'idle' as const, activeTurnId: null };
  const items = [
    { id: 'u1', type: 'userMessage', _turnId: 'turn-1', _turnStatus: 'failed', content: [{ type: 'text', text: 'one' }] },
    { id: 'u2', type: 'userMessage', _turnId: 'turn-2', _turnStatus: 'completed', content: [{ type: 'text', text: 'two' }] },
    { id: 'u3', type: 'userMessage', _turnId: 'turn-3', _turnStatus: 'failed', content: [{ type: 'text', text: 'three' }] },
    { id: 's3', type: 'userMessage', _turnId: 'turn-3', _turnStatus: 'failed', steered: true, content: [{ type: 'text', text: 'steer' }] },
  ];
  assert.equal(failedUserRow(items, idle, 'turn-1')?.id, 'u1');
  assert.equal(failedUserRow(items, idle, 'turn-3')?.id, 'u3');
  // The named turn succeeded: fall back to the newest failed row rather than offer it.
  assert.equal(failedUserRow(items, idle, 'turn-2')?.id, 'u3');
  assert.equal(failedUserRow(items, idle, null)?.id, 'u3');
  assert.equal(failedUserRow(items, idle, 'turn-9')?.id, 'u3');
  assert.equal(failedUserRow([items[1]], idle, 'turn-2'), undefined);
  assert.equal(failedUserRow([], idle, null), undefined);
});

test('three or more finished steps fold into one row; the live step and prose stay put', () => {
  const cmd = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'commandExecution', status: 'completed', exitCode: 0, durationMs: 1000, ...extra });
  const items = [
    { id: 'r1', type: 'reasoning' }, cmd('c1'), cmd('c2'), { id: 'r2', type: 'reasoning' }, cmd('c3', { exitCode: 1, status: 'failed' }),
    { id: 'a1', type: 'agentMessage' },
    cmd('c4'), cmd('c5'),
    { id: 'img', type: 'imageView' },
    cmd('c6'), cmd('c7'), cmd('c8', { status: 'inProgress', exitCode: null }),
  ];
  const segments = foldSteps(items, 'c8');
  assert.deepEqual(segments.map(s => s.kind === 'steps' ? `[${s.items.map(i => i.id).join(',')}]` : s.item.id),
    ['r1', 'c1', 'c2', 'r2', 'c3', 'a1', 'c4', 'c5', 'img', 'c6', 'c7', 'c8']);
  // The key is the run's first item, so a growing run keeps its mount.
  assert.equal(segments[0].kind, 'item');
  // Nothing is dropped or reordered.
  assert.deepEqual(segments.flatMap(s => s.kind === 'steps' ? s.items : [s.item]).map(i => i.id), items.map(i => i.id));
});

test('a folded run summarises what ran, what failed and how long it took', () => {
  const summary = summarizeSteps([
    { id: 'c1', type: 'commandExecution', status: 'completed', exitCode: 0, durationMs: 65_000 },
    { id: 'c2', type: 'commandExecution', status: 'failed', exitCode: 2, durationMs: 65_000 },
    { id: 'f1', type: 'fileChange', status: 'completed', changes: [{ path: 'a.ts' }, { path: 'b.ts' }] },
    { id: 'f2', type: 'fileChange', status: 'completed', changes: [{ path: 'a.ts' }] },
    { id: 'r', type: 'reasoning' },
  ]);
  assert.deepEqual(summary, { label: 'Ran 2 commands, edited 2 files', failed: 1, durationMs: 130_000 });
  assert.equal(stepDuration(summary.durationMs), '2m 10s');
  assert.equal(summarizeSteps([{ id: 't', type: 'mcpToolCall', status: 'completed' }]).label, 'Used 1 tool');
  assert.equal(summarizeSteps([{ id: 't', type: 'mcpToolCall' }]).durationMs, null);
});

test('step state and durations read the same for every step kind', () => {
  assert.equal(stepState({ id: 'a', type: 'commandExecution', status: 'completed', exitCode: 0 }), 'done');
  assert.equal(stepState({ id: 'a', type: 'commandExecution', status: 'completed', exitCode: 1 }), 'failed');
  assert.equal(stepState({ id: 'a', type: 'commandExecution', status: 'inProgress' }), 'running');
  assert.equal(stepState({ id: 'a', type: 'mcpToolCall', status: 'completed', success: false }), 'failed');
  assert.equal(stepState({ id: 'a', type: 'fileChange', status: 'declined' }), 'declined');
  assert.equal(stepState({ id: 'a', type: 'mcpToolCall' }), 'unknown');
  assert.equal(stepDuration(400), '<1s');
  assert.equal(stepDuration(4200), '4.2s');
  assert.equal(stepDuration(36_000), '36s');
  assert.equal(stepDuration(3_900_000), '1h 5m');
  assert.equal(stepDuration(119_600), '2m');
  assert.equal(stepDuration(3_599_600), '1h');
  assert.equal(stepDuration(undefined), null);
});
