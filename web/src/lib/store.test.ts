import assert from 'node:assert/strict';
import test from 'node:test';
import { INITIAL, echoCore, reduce, sameAttachments } from './store.js';
import { deliveryStage, failedUserRow } from './turns.js';

test('terminal snapshots advance existing tool output and completed status', () => {
  const hydrate = (items: any[]) => ({ t: 'hydrate' as const, threadId: 'terminal-laptop-main', items, cwd: null, name: 'Codex', readOnly: true });
  const initial = reduce({ ...INITIAL, threadId: 'terminal-laptop-main' }, hydrate([
    { id: 'tool', type: 'commandExecution', status: 'inProgress', aggregatedOutput: 'partial', _turnStatus: 'inProgress' },
  ]));
  const complete = reduce(initial, hydrate([
    { id: 'tool', type: 'commandExecution', status: 'completed', aggregatedOutput: 'partial\nfinished', _turnStatus: 'completed' },
  ]));
  assert.equal(complete.items[0].status, 'completed');
  assert.equal(complete.items[0].aggregatedOutput, 'partial\nfinished');
  assert.equal(complete.items[0]._turnStatus, 'completed');
});

test('terminal tail snapshots do not append obsolete transcript rows after new output', () => {
  const hydrate = (items: any[]) => ({ t: 'hydrate' as const, threadId: 'terminal-main', items, cwd: null, name: null, readOnly: true });
  const previous = reduce({ ...INITIAL, threadId: 'terminal-main' }, hydrate([
    { id: 'old', type: 'agentMessage', text: 'old tail' },
  ]));
  const next = reduce(previous, hydrate([{ id: 'new', type: 'agentMessage', text: 'new tail' }]));
  assert.deepEqual(next.items.map(item => item.id), ['new']);
});

test('tool clocks use server timestamps through deltas and terminal receipts', () => {
  const state=reduce({...INITIAL,threadId:'t'}, {t:'events',events:[
    {seq:1,method:'item/started',params:{threadId:'t',item:{id:'tool',type:'commandExecution',updatedAtMs:1000}}},
    {seq:2,method:'item/commandExecution/outputDelta',params:{threadId:'t',itemId:'tool',delta:'hello',activityAt:4000}},
  ]});
  assert.equal(state.items[0].updatedAtMs,4000);
  const done=reduce(state,{t:'events',events:[{seq:3,method:'item/completed',params:{threadId:'t',item:{id:'tool',type:'commandExecution',updatedAtMs:5000,completedAtMs:5000,status:'completed'}}}]});
  assert.equal(done.items[0].completedAtMs,5000);
  assert.equal(state.items[0].completedAtMs,undefined);
});

test('steering acknowledgement changes only its row, preserving text and live turn', () => {
  const state = {...INITIAL, runState: 'running' as const, activeTurnId: 't1', items: [
    {id: 'local-c1', type: 'userMessage', steered: true, steerDelivery: 'sending', content: [{type: 'text', text: 'correction'}]},
  ]};
  const failed = reduce(state, {t: 'steerDelivery', id: 'local-c1', status: 'failed'});
  assert.equal(failed.items[0].steerDelivery, 'failed');
  assert.deepEqual(failed.items[0].content, state.items[0].content);
  assert.equal(failed.runState, 'running');
  assert.equal(failed.activeTurnId, 't1');
  const accepted = reduce(state, {t: 'steerDelivery', id: 'local-c1', status: 'accepted'});
  assert.equal(accepted.items[0].steerDelivery, 'accepted');
});

test('a reset store rejects events tagged for the previous thread', () => {
  const reset = reduce(
    { ...INITIAL, threadId: 'claude-old', runState: 'running', activeTurnId: 'turn-old' },
    { t: 'reset', cwd: '/work' },
  );
  const afterLateEvent = reduce(reset, {
    t: 'events',
    events: [
      {
        seq: 1,
        method: 'turn/started',
        params: { threadId: 'claude-old', turn: { id: 'late-turn' } },
      },
    ],
  });

  assert.equal(afterLateEvent, reset);
  assert.equal(afterLateEvent.threadId, null);
  assert.equal(afterLateEvent.runState, 'idle');
  assert.equal(afterLateEvent.activeTurnId, null);
});

test('an echoed user message replaces its optimistic twin and remembers the local id', () => {
  const optimistic = reduce(
    { ...INITIAL, threadId: 't1' },
    { t: 'push', item: { type: 'userMessage', id: 'local-c1', content: [{ type: 'text', text: 'hi' }] } },
  );
  const echoed = reduce(optimistic, {
    t: 'events',
    events: [{ seq: 1, method: 'item/completed', params: { threadId: 't1', item: { type: 'userMessage', id: 'srv-9', clientId: 'c1', content: [] } } }],
  });
  assert.equal(echoed.items.length, 1);
  assert.equal(echoed.items[0].id, 'srv-9');
  assert.equal(echoed.items[0].localId, 'local-c1');
  assert.equal(echoed.pos['srv-9'], 0);
  assert.equal('local-c1' in echoed.pos, false);

  // The same swap through hydration keeps the durable id and the local twin's id.
  const hydrated = reduce(optimistic, {
    t: 'hydrate',
    threadId: 't1',
    items: [{ type: 'userMessage', id: 'srv-9', clientId: 'c1', content: [] }],
    cwd: null,
    name: null,
  });
  assert.equal(hydrated.items.length, 1);
  assert.equal(hydrated.items[0].id, 'srv-9');
  assert.equal(hydrated.items[0].localId, 'local-c1');
});

test('a stale hydration snapshot cannot repopulate a reset store', () => {
  const reset = reduce(
    { ...INITIAL, threadId: 'claude-old' },
    { t: 'reset', cwd: '/fresh' },
  );
  const afterLateHydrate = reduce(reset, {
    t: 'hydrate',
    threadId: 'claude-old',
    items: [{ id: 'old-item', type: 'agentMessage', text: 'old reply' }],
    cwd: '/old',
    name: 'old thread',
    readOnly: true,
    queued: [{ id: 'queued-old', threadId: 'claude-old', clientId: 'c1', text: 'old', createdAt: 1 }],
    terminal: { available: true, kind: 'tmux', label: 'old-pane', takeover: null },
  });

  assert.equal(afterLateHydrate, reset);
  assert.equal(afterLateHydrate.readOnly, false);
  assert.deepEqual(afterLateHydrate.queued, []);
  assert.equal(afterLateHydrate.terminal, null);
});

test('tiller/alternatives attaches pingable retry routes to the failed turn notice', () => {
  const failed = reduce(
    { ...INITIAL, threadId: 't1', runState: 'running', activeTurnId: 'turn-7' },
    {
      t: 'events',
      events: [{
        seq: 1,
        method: 'turn/completed',
        params: { threadId: 't1', turn: { id: 'turn-7', status: 'failed', error: { message: '402 Insufficient Balance' } } },
      }],
    },
  );
  assert.equal(failed.notice?.kind, 'error');
  assert.equal(failed.notice?.alternatives, undefined);

  const alternatives = [
    { model: 'tiller-proxy::claude-opus-5', label: 'Opus 5', ms: 812 },
    { model: 'tiller-proxy::glm-5.3', label: 'GLM 5.3', ms: 1204 },
  ];
  const offered = reduce(failed, {
    t: 'events',
    events: [{
      seq: 2,
      method: 'tiller/alternatives',
      params: { threadId: 't1', turnId: 'turn-7', failedModel: 'deepseek-v4.1', message: '402 Insufficient Balance', alternatives },
    }],
  });
  // The turn's own notice keeps its kind and message; the offer rides on it.
  assert.equal(offered.notice?.kind, 'error');
  assert.equal(offered.notice?.message, '402 Insufficient Balance');
  assert.deepEqual(offered.notice?.alternatives, alternatives);
  assert.equal(offered.notice?.retryTurnId, 'turn-7');

  // Without a preceding failure notice the event raises one of its own.
  const cold = reduce({ ...INITIAL, threadId: 't1' }, {
    t: 'events',
    events: [{
      seq: 3,
      method: 'tiller/alternatives',
      params: { threadId: 't1', turnId: 'turn-8', failedModel: 'x', message: '429 Too Many Requests', alternatives },
    }],
  });
  assert.equal(cold.notice?.kind, 'error');
  assert.equal(cold.notice?.message, '429 Too Many Requests');
  assert.deepEqual(cold.notice?.alternatives, alternatives);
  assert.equal(cold.notice?.retryTurnId, 'turn-8');
});

test('tiller/alternatives for another thread leaves the open transcript alone', () => {
  const before = reduce(
    { ...INITIAL, threadId: 't1' },
    { t: 'notice', notice: { kind: 'error', message: 'Turn failed' } },
  );
  const after = reduce(before, {
    t: 'events',
    events: [{
      seq: 1,
      method: 'tiller/alternatives',
      params: { threadId: 't2', turnId: 'turn-9', failedModel: 'x', message: 'nope', alternatives: [{ model: 'm', label: 'M' }] },
    }],
  });
  assert.equal(after, before);
  assert.equal(after.notice?.alternatives, undefined);
});

const ev = (seq: number, method: string, params: Record<string, unknown>) => ({ seq, method, params: { threadId: 't1', ...params } });
const ask = (text: string) => ({ type: 'text', text });

test('turn/started claims the optimistic echo and a failed completion marks it failed', () => {
  const sent = reduce(
    { ...INITIAL, threadId: 't1' },
    { t: 'push', item: { type: 'userMessage', id: 'local-c1', content: [ask('hi')] } },
  );
  assert.equal(deliveryStage(sent.items[0], sent), 'sending');

  const running = reduce(sent, { t: 'events', events: [ev(1, 'turn/started', { turn: { id: 'turn-1' } })] });
  assert.equal(running.items[0]._turnId, 'turn-1');
  assert.equal(deliveryStage(running.items[0], running), 'sent');

  // The server echo (Codex/Claude) arrives after turn/started — the claim survives the swap.
  const echoed = reduce(running, {
    t: 'events',
    events: [ev(2, 'item/completed', { item: { type: 'userMessage', id: 'srv-1', clientId: 'c1', content: [ask('hi')] } })],
  });
  assert.equal(echoed.items.length, 1);
  assert.equal(echoed.items[0].id, 'srv-1');
  assert.equal(echoed.items[0]._turnId, 'turn-1');
  assert.equal(deliveryStage(echoed.items[0], echoed), 'sent');

  const failed = reduce(echoed, {
    t: 'events',
    events: [ev(3, 'turn/completed', { turn: { id: 'turn-1', status: 'failed', error: { message: '402 Insufficient Balance' } } })],
  });
  assert.equal(failed.items[0]._turnStatus, 'failed');
  assert.equal(deliveryStage(failed.items[0], failed), 'failed');
  assert.equal(failed.notice?.kind, 'error');

  // Hermes never echoes the user row: the local row alone still reaches `failed`.
  const hermes = reduce(running, {
    t: 'events',
    events: [ev(2, 'turn/completed', { turn: { id: 'turn-1', status: 'failed', error: { message: 'boom' } } })],
  });
  assert.equal(hermes.items[0].id, 'local-c1');
  assert.equal(deliveryStage(hermes.items[0], hermes), 'failed');

  // A steer mid-turn is never claimed as the turn's opener.
  const steered = reduce(
    reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: { type: 'userMessage', id: 'local-s1', content: [ask('also')], steered: true } }),
    { t: 'events', events: [ev(1, 'turn/started', { turn: { id: 'turn-2' } })] },
  );
  assert.equal(steered.items[0]._turnId, undefined);
});

test('a completed turn leaves its user row unlabelled; a refused send reads failed', () => {
  const done = reduce(
    reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: { type: 'userMessage', id: 'local-c1', content: [ask('hi')] } }),
    {
      t: 'events',
      events: [
        ev(1, 'turn/started', { turn: { id: 'turn-1' } }),
        ev(2, 'item/completed', { turnId: 'turn-1', item: { type: 'agentMessage', id: 'a1', text: 'hello' } }),
        ev(3, 'turn/completed', { turn: { id: 'turn-1', status: 'completed' } }),
      ],
    },
  );
  assert.equal(deliveryStage(done.items[0], done), 'done');
  assert.equal(done.items[1]._turnId, 'turn-1');

  // turn/start itself threw: the hook goes idle and no turn ever claimed the row.
  const refused = reduce(
    reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: { type: 'userMessage', id: 'local-c2', content: [ask('hi')] } }),
    { t: 'idle' },
  );
  assert.equal(deliveryStage(refused.items[0], refused), 'failed');
});

test('dropFailedTurn removes the failed user row and its turn, never a completed answer', () => {
  const hydrated = reduce(
    reduce(INITIAL, { t: 'hydrating', threadId: 't1' }),
    {
      t: 'hydrate',
      threadId: 't1',
      items: [
        { type: 'userMessage', id: 'u1', _turnId: 'turn-1', _turnStatus: 'completed', content: [ask('first')] },
        { type: 'agentMessage', id: 'a1', _turnId: 'turn-1', _turnStatus: 'completed', text: 'ok' },
        { type: 'userMessage', id: 'u2', _turnId: 'turn-2', _turnStatus: 'failed', content: [ask('second')] },
        { type: 'reasoning', id: 'r2', _turnId: 'turn-2', _turnStatus: 'failed', summary: ['…'] },
      ],
      cwd: null,
      name: null,
    },
  );

  const dropped = reduce(hydrated, { t: 'dropFailedTurn', id: 'u2' });
  assert.deepEqual(dropped.items.map(item => item.id), ['u1', 'a1']);
  assert.deepEqual(dropped.pos, { u1: 0, a1: 1 });
  assert.equal(dropped.items.some(item => item.type === 'userMessage' && item._turnId === 'turn-2'), false);

  // A message whose turn succeeded is not replaceable — the state is untouched.
  assert.equal(reduce(hydrated, { t: 'dropFailedTurn', id: 'u1' }), hydrated);
  assert.equal(reduce(hydrated, { t: 'dropFailedTurn', id: 'missing' }), hydrated);
});

test('replace-and-retry: after the drop the new echo is the only row with that text', () => {
  const failed = reduce(
    reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: { type: 'userMessage', id: 'local-c1', content: [ask('do the thing')] } }),
    {
      t: 'events',
      events: [
        ev(1, 'turn/started', { turn: { id: 'turn-1' } }),
        ev(2, 'turn/completed', { turn: { id: 'turn-1', status: 'failed', error: { message: '402 Insufficient Balance' } } }),
        ev(3, 'tiller/alternatives', { turnId: 'turn-1', failedModel: 'x', message: '402 Insufficient Balance', alternatives: [{ model: 'gpt-5.6', label: 'GPT 5.6' }] }),
      ],
    },
  );
  const target = failedUserRow(failed.items, failed, failed.notice?.retryTurnId);
  assert.equal(target?.id, 'local-c1');

  // What `retryWith`/`resend` dispatch, in order: drop, clear notice, optimistic echo.
  let next = reduce(failed, { t: 'dropFailedTurn', id: target!.id });
  next = reduce(next, { t: 'notice', notice: null });
  next = reduce(next, { t: 'push', item: { type: 'userMessage', id: 'local-c2', content: [ask('do the thing')] } });
  const users = next.items.filter(item => item.type === 'userMessage');
  assert.equal(users.length, 1);
  assert.equal(users[0].id, 'local-c2');
  assert.equal(next.notice, null);
  assert.equal(deliveryStage(users[0], next), 'sending');

  // The retried turn runs and completes: the label goes quiet.
  const retried = reduce(next, {
    t: 'events',
    events: [
      ev(4, 'turn/started', { turn: { id: 'turn-2' } }),
      ev(5, 'turn/completed', { turn: { id: 'turn-2', status: 'completed' } }),
    ],
  });
  assert.equal(retried.items.filter(item => item.type === 'userMessage').length, 1);
  assert.equal(deliveryStage(retried.items[0], retried), 'done');
  assert.equal(failedUserRow(retried.items, retried, null), undefined);
});

test('a resync re-read merges into the open thread without wiping it', () => {
  const open = {
    ...INITIAL, threadId: 't1', conversation: 3, threadName: 'work',
    items: [
      { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] },
      { id: 'a1', type: 'agentMessage', text: 'hello' },
    ],
    pos: { u1: 0, a1: 1 },
  };
  // What openThread does: `hydrating` starts from INITIAL — items gone, skeleton on, conversation bumped.
  const reopened = reduce(open, { t: 'hydrating', threadId: 't1' });
  assert.equal(reopened.items.length, 0);
  assert.equal(reopened.hydrating, true);
  assert.equal(reopened.conversation, 4);
  // What resyncThread does: a bare `hydrate` keeps what is on screen and appends what ran while the tab slept.
  const resynced = reduce(open, {
    t: 'hydrate', threadId: 't1', cwd: null, name: 'work',
    items: [...open.items, { id: 'a2', type: 'agentMessage', text: 'and more' }],
  });
  assert.equal(resynced.hydrating, false);
  assert.equal(resynced.conversation, 3);
  assert.deepEqual(resynced.items.map(item => item.id), ['u1', 'a1', 'a2']);
  assert.equal(resynced.pos.a2, 2);
});

// ------------------------------------------------- terminal-owned sessions

const terminalRow = (clientId: string, text: string, sentAt = Date.now()) => ({
  type: 'userMessage', id: `local-${clientId}`, clientId, content: [ask(text)], terminalInjected: true, sentAt,
});

test('a terminal send shows at once without owning the run state, then its helm echo swaps in by clientId', () => {
  const sent = reduce({ ...INITIAL, threadId: 't1', readOnly: true }, { t: 'push', item: terminalRow('c1', 'fix the test') });
  assert.equal(sent.items.length, 1);
  assert.equal(sent.runState, 'idle', 'the terminal owns that turn — the composer must not go running');
  assert.equal(sent.turnStartedAt, null);
  assert.equal(deliveryStage(sent.items[0], sent), 'sending');

  // The helm's immediate echo: bare `text`, no `content` parts.
  const echoed = reduce(sent, {
    t: 'events',
    events: [ev(1, 'item/completed', { item: { id: 'terminal-c1', type: 'userMessage', text: 'fix the test', clientId: 'c1', terminalInjected: true } })],
  });
  assert.equal(echoed.items.length, 1);
  assert.equal(echoed.items[0].id, 'terminal-c1');
  assert.equal(echoed.items[0].localId, 'local-c1');
  assert.deepEqual(echoed.items[0].content, [ask('fix the test')], 'the echo carries text only; the row keeps renderable content');
  assert.equal(echoed.items[0].sentAt, sent.items[0].sentAt, 'the dedupe window opened at the send');
  assert.deepEqual(echoed.pos, { 'terminal-c1': 0 });
  assert.equal(deliveryStage(echoed.items[0], echoed), 'done');
});

test('the tailed transcript copy of a terminal send folds into the row by identical text within 30 s', () => {
  const sent = reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: terminalRow('c1', 'fix the test') });
  const echoed = reduce(sent, {
    t: 'events',
    events: [ev(1, 'item/completed', { item: { id: 'terminal-c1', type: 'userMessage', text: 'fix the test', clientId: 'c1', terminalInjected: true } })],
  });
  // ~5 s later the watcher re-emits the transcript's own row: new id, no clientId.
  const tailed = reduce(echoed, {
    t: 'events',
    events: [ev(2, 'item/completed', { item: { id: 'claude-x-h100001', type: 'userMessage', content: [ask('fix the test')] } })],
  });
  assert.equal(tailed.items.length, 1, 'same message, not a repeat');
  assert.equal(tailed.items[0].id, 'claude-x-h100001', 'the durable transcript id wins so a later hydration matches by id');
  assert.equal(tailed.items[0].localId, 'local-c1', 'the render key holds through both swaps');
  assert.equal(tailed.items[0].terminalInjected, true);
  assert.deepEqual(tailed.pos, { 'claude-x-h100001': 0 });

  // An older helm never echoes: the transcript copy alone still replaces the optimistic row.
  const oldHelm = reduce(sent, {
    t: 'events',
    events: [ev(1, 'item/completed', { item: { id: 'claude-x-h7', type: 'userMessage', content: [ask('fix the test')] } })],
  });
  assert.equal(oldHelm.items.length, 1);
  assert.equal(oldHelm.items[0].id, 'claude-x-h7');
  assert.equal(deliveryStage(oldHelm.items[0], oldHelm), 'done');

  // Different text, or the same text outside the window, is a genuine new row.
  const other = reduce(echoed, { t: 'events', events: [ev(3, 'item/completed', { item: { id: 'claude-x-h8', type: 'userMessage', content: [ask('something else')] } })] });
  assert.equal(other.items.length, 2);
  const stale = reduce(
    reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: terminalRow('c2', 'again', Date.now() - 31_000) }),
    { t: 'events', events: [ev(4, 'item/completed', { item: { id: 'claude-x-h9', type: 'userMessage', content: [ask('again')] } })] },
  );
  assert.equal(stale.items.length, 2);
});

test('a terminal steer keeps its steered state across the echo and takes delivery marks by local id', () => {
  const steering = reduce(
    { ...INITIAL, threadId: 't1' },
    { t: 'push', item: { ...terminalRow('s1', 'no, the other file'), steered: true, steerDelivery: 'sending' } },
  );
  assert.equal(steering.runState, 'idle');
  // The echo lands before the RPC resolves: the accepted mark must still find the row.
  const echoed = reduce(steering, {
    t: 'events',
    events: [ev(1, 'item/completed', { item: { id: 'terminal-s1', type: 'userMessage', text: 'no, the other file', clientId: 's1', terminalInjected: true } })],
  });
  assert.equal(echoed.items[0].steered, true);
  assert.equal(echoed.items[0].steerDelivery, 'sending');
  const accepted = reduce(echoed, { t: 'steerDelivery', id: 'local-s1', status: 'accepted' });
  assert.equal(accepted.items[0].steerDelivery, 'accepted');
  assert.equal(accepted.items[0].id, 'terminal-s1');
  assert.equal(deliveryStage(accepted.items[0], accepted), 'done', 'steers never wear a delivery label of their own');
});

test('a refused terminal paste reads failed and is replaceable by a retry', () => {
  const sent = reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: terminalRow('c1', 'hi') });
  const failed = reduce(sent, { t: 'terminalDelivery', id: 'local-c1', status: 'failed' });
  assert.equal(deliveryStage(failed.items[0], failed), 'failed');
  const dropped = reduce(failed, { t: 'dropFailedTurn', id: 'local-c1' });
  assert.equal(dropped.items.length, 0);
});

test('hydration merges a terminal-injected live row into its transcript twin by text, newest first', () => {
  const live = reduce(
    reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: terminalRow('c1', 'run it') }),
    { t: 'events', events: [ev(1, 'item/completed', { item: { id: 'terminal-c1', type: 'userMessage', text: 'run it', clientId: 'c1', terminalInjected: true } })] },
  );
  // A resync after a replay gap: the transcript already holds the pasted line (twice — an older identical ask too).
  const merged = reduce(live, {
    t: 'hydrate', threadId: 't1', cwd: null, name: null,
    items: [
      { id: 'h1', type: 'userMessage', content: [ask('run it')] },
      { id: 'a1', type: 'agentMessage', text: 'done' },
      { id: 'h2', type: 'userMessage', content: [ask('run it')] },
    ],
  });
  assert.deepEqual(merged.items.map(item => item.id), ['h1', 'a1', 'h2'], 'no fourth row');
  assert.equal(merged.items[2].localId, 'local-c1', 'the newest transcript twin took the live row');
  assert.equal(merged.items[0].localId, undefined);
  assert.deepEqual(merged.pos, { h1: 0, a1: 1, h2: 2 });
});

test('authoritative Hermes hydration folds completed twins and preserves running and pending messages', () => {
  const threadId = 'hermes-reconnect';
  const live: any[] = [
    { id: 'local-c1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }], _turnId: 'done', _turnStatus: 'completed' },
    { id: 'live-think', type: 'reasoning', content: ['Consider it'], startedAtMs: 100, completedAtMs: 300, _turnId: 'done', _turnStatus: 'completed' },
    { id: 'live-answer', type: 'agentMessage', text: 'Hello!', _turnId: 'done', _turnStatus: 'completed' },
    { id: 'old-draft', type: 'agentMessage', text: 'abandoned', _turnId: 'done', _turnStatus: 'completed' },
    { id: 'live-current', type: 'agentMessage', text: 'Writing', _turnId: 'current' },
    { id: 'local-pending', type: 'userMessage', content: [{ type: 'text', text: 'next' }] },
  ];
  const hydrated: any[] = [
    { id: 'hist-user', type: 'userMessage', content: [{ type: 'text', text: 'hello' }], _turnId: 'hist', _turnStatus: 'completed' },
    { id: 'hist-think', type: 'reasoning', content: ['Consider it'], _turnId: 'hist', _turnStatus: 'completed' },
    { id: 'hist-answer', type: 'agentMessage', text: 'Hello!', _turnId: 'hist', _turnStatus: 'completed' },
  ];
  const action = { t: 'hydrate' as const, threadId, items: hydrated, cwd: null, name: null, authoritative: true, running: true, activeTurnId: 'current' };
  const state = reduce({ ...INITIAL, threadId, items: live, runState: 'running', activeTurnId: 'current' }, action);
  assert.deepEqual(state.items.map(item => item.id), ['hist-user', 'hist-think', 'hist-answer', 'live-current', 'local-pending']);
  assert.equal(state.items[0].localId, 'local-c1');
  assert.equal(state.items[1].startedAtMs, 100);
  assert.deepEqual(reduce(state, action).items, state.items);
});

test('reconnected deltas create missing rows and carry their turn identity', () => {
  const threadId = 'hermes-recovery';
  const next = reduce({ ...INITIAL, threadId, activeTurnId: 'turn-1' }, { t: 'events', events: [
    { seq: 1, method: 'item/agentMessage/delta', params: { threadId, itemId: 'a', delta: 'Hello' } },
    { seq: 2, method: 'item/reasoning/textDelta', params: { threadId, itemId: 'r', turnId: 'turn-2', delta: 'Think' } },
    { seq: 3, method: 'item/commandExecution/outputDelta', params: { threadId, itemId: 't', delta: 'Output' } },
    { seq: 4, method: 'item/plan/delta', params: { threadId, itemId: 'p', delta: 'Plan' } },
    { seq: 5, method: 'item/agentMessage/delta', params: { threadId, itemId: 'a', delta: ' again' } },
  ] });
  assert.equal(next.items.length, 4);
  assert.equal(next.items[0].text, 'Hello again');
  assert.equal(next.items[0]._turnId, 'turn-1');
  assert.equal(next.items[1]._turnId, 'turn-2');
  assert.deepEqual(next.items[1].content, ['Think']);
  assert.equal(next.items[2].aggregatedOutput, 'Output');
  assert.equal(next.items[3].text, 'Plan');
});

test('Hermes progress is thread scoped and undelivered steering stays recoverable', () => {
  const state = { ...INITIAL, threadId: 'hermes-open' };
  const event = (threadId: string, method: string, params: object) => ({ seq: 1, method, params: { threadId, ...params } });
  const unchanged = reduce(state, { t: 'events', events: [event('hermes-other', 'tiller/turnProgress', { message: 'Wrong' })] });
  assert.equal(unchanged.progress, null);
  const next = reduce(state, { t: 'events', events: [event('hermes-open', 'tiller/turnProgress', { message: 'Reading data' }), event('hermes-open', 'tiller/steerUndelivered', { text: 'Try a shorter answer' })] });
  assert.equal(next.progress, 'Reading data');
  assert.equal(next.undeliveredSteer, 'Try a shorter answer');
  assert.equal(reduce(next, { t: 'clearUndeliveredSteer' }).undeliveredSteer, null);
});

// ------------------------------- "my message after the response, and before it too" (2026-10-24)

const echoOf = (clientId: string, text: string) => ({ id: `terminal-${clientId}`, type: 'userMessage', text, clientId, terminalInjected: true });
const sentToBusyTerminal = (clientId: string, text: string, sentAt = Date.now()) => reduce(
  reduce({ ...INITIAL, threadId: 't1', readOnly: true, items: [
    { id: 'u0', type: 'userMessage', content: [ask('fix the build')] },
    { id: 'a0', type: 'agentMessage', text: 'Building…' },
  ], pos: { u0: 0, a0: 1 } }, { t: 'push', item: terminalRow(clientId, text, sentAt) }),
  { t: 'events', events: [ev(1, 'item/completed', { item: echoOf(clientId, text) })] },
);
const resync = (state: any, items: any[]) => reduce(state, { t: 'hydrate', threadId: 't1', cwd: null, name: null, readOnly: true, items });
const userTexts = (state: any) => state.items.filter((item: any) => item.type === 'userMessage').map((item: any) => item.content?.[0]?.text);

test('back on a busy terminal thread: the helm names the queued prompt by its echo, so it shows once, before the reply', () => {
  const sent = sentToBusyTerminal('c1', 'also check the logs', Date.now() - 10 * 60_000);
  // The phone slept through the turn; the re-read holds the transcript row under the echo's id.
  const back = resync(sent, [
    { id: 'u0', type: 'userMessage', content: [ask('fix the build')] },
    { id: 'a0', type: 'agentMessage', text: 'Building…' },
    { id: 'terminal-c1', type: 'userMessage', clientId: 'c1', terminalInjected: true, content: [ask('also check the logs')] },
    { id: 'a1', type: 'agentMessage', text: 'Build fixed; the logs are clean.' },
  ]);
  assert.deepEqual(back.items.map((item) => item.id), ['u0', 'a0', 'terminal-c1', 'a1']);
  assert.equal(back.items[2].localId, 'local-c1', 'the render key holds');
});

test('a stale terminal echo folds into its transcript twin by words, however old, instead of trailing the reply', () => {
  const sent = sentToBusyTerminal('c1', 'look at this\n\nAttached image "photo.jpg": /up/a.jpg', Date.now() - 10 * 60_000);
  // An older helm (or one that lost track) re-read the row without id or clientId, in Claude Code's words.
  const back = resync(sent, [
    { id: 'u0', type: 'userMessage', content: [ask('fix the build')] },
    { id: 'a0', type: 'agentMessage', text: 'Building…' },
    { id: 'claude-x-h5', type: 'userMessage', content: [ask('[Image #1]look at this\n\nAttached image "photo.jpg":')] },
    { id: 'a1', type: 'agentMessage', text: 'A menu screenshot.' },
  ]);
  assert.deepEqual(back.items.map((item) => item.id), ['u0', 'a0', 'claude-x-h5', 'a1'], 'no copy after the reply');
  assert.equal(back.items[2].terminalInjected, true);
  assert.equal(back.items[2].localId, 'local-c1');
  // A late echo under the write's client id lands on the twin, not in a new row.
  const late = reduce(back, { t: 'events', events: [ev(9, 'item/completed', { item: echoOf('c1', 'look at this') })] });
  assert.deepEqual(late.items.map((item) => item.id), ['u0', 'a0', 'claude-x-h5', 'a1']);
  // Still pending (the transcript has no twin yet): the write stays, at the end, until it lands.
  const pending = resync(sentToBusyTerminal('c2', 'and add tests'), [
    { id: 'u0', type: 'userMessage', content: [ask('fix the build')] },
    { id: 'a0', type: 'agentMessage', text: 'Building…' },
  ]);
  assert.deepEqual(userTexts(pending), ['fix the build', 'and add tests']);
});

test('repeated identical terminal writes fold into their own twins, in order', () => {
  let state = reduce({ ...INITIAL, threadId: 't1', readOnly: true }, { t: 'push', item: terminalRow('c1', 'yes', Date.now() - 120_000) });
  state = reduce(state, { t: 'push', item: terminalRow('c2', 'yes', Date.now() - 60_000) });
  const back = resync(state, [
    { id: 'h1', type: 'userMessage', content: [ask('yes')] },
    { id: 'a1', type: 'agentMessage', text: 'one' },
    { id: 'h2', type: 'userMessage', content: [ask('yes')] },
    { id: 'a2', type: 'agentMessage', text: 'two' },
  ]);
  assert.deepEqual(back.items.map((item) => [item.id, item.localId]), [['h1', 'local-c1'], ['a1', undefined], ['h2', 'local-c2'], ['a2', undefined]]);
});

test('pastes the terminal merged into one prompt leave one row, live and after a re-read', () => {
  let state = reduce({ ...INITIAL, threadId: 't1', readOnly: true }, { t: 'push', item: terminalRow('m1', 'just look at this') });
  for (const [clientId, text] of [['m2', 'and this'], ['m3', 'research it']]) state = reduce(state, { t: 'push', item: terminalRow(clientId, text) });
  state = reduce(state, { t: 'events', events: [1, 2, 3].map((n) => ev(n, 'item/completed', { item: echoOf(`m${n}`, ['just look at this', 'and this', 'research it'][n - 1]) })) });
  assert.equal(state.items.length, 3);
  const prompt = { id: 'terminal-m1', type: 'userMessage', clientId: 'm1', terminalInjected: true, absorbedIds: ['terminal-m2', 'terminal-m3'], absorbedClientIds: ['m2', 'm3'],
    content: [ask('[Image #2]just look at this\n\nAttached image "b.jpg":[Image #3]and this\n\nAttached image "c.jpg":research it')] };
  const live = reduce(state, { t: 'events', events: [ev(4, 'item/completed', { item: prompt })] });
  assert.deepEqual(live.items.map((item) => item.id), ['terminal-m1']);
  assert.deepEqual(live.pos, { 'terminal-m1': 0 });
  const back = resync(state, [prompt, { id: 'a1', type: 'agentMessage', text: 'Researching.' }]);
  assert.deepEqual(back.items.map((item) => item.id), ['terminal-m1', 'a1']);
});

test('the transcript row in the terminal\'s own words folds into the fresh write live', () => {
  const sent = reduce({ ...INITIAL, threadId: 't1' }, { t: 'push', item: terminalRow('c1', 'see\n\nAttached image "p.jpg": /up/p.jpg') });
  const tailed = reduce(sent, { t: 'events', events: [ev(1, 'item/completed', { item: { id: 'claude-x-h3', type: 'userMessage', content: [ask('[Image #1]see\n\nAttached image "p.jpg":')] } })] });
  assert.deepEqual(tailed.items.map((item) => item.id), ['claude-x-h3']);
  assert.equal(tailed.items[0].localId, 'local-c1');
});

test('a live Codex terminal poll never appends a write its snapshot already holds', () => {
  const threadId = 'terminal-laptop-main';
  const sent = reduce(reduce({ ...INITIAL, threadId, readOnly: true }, { t: 'push', item: terminalRow('k1', 'continue') }), {
    t: 'events', events: [{ seq: 1, method: 'item/completed', params: { threadId, item: echoOf('k1', 'continue\n\nAttached image "p.jpg": /up/p.jpg') } }],
  });
  const poll = (state: any) => reduce(state, { t: 'hydrate', threadId, cwd: null, name: null, readOnly: true, items: [
    { id: 'rollout-90', type: 'userMessage', content: [ask('continue\n\nAttached image "p.jpg": /up/p.jpg')] },
    { id: 'rollout-91', type: 'agentMessage', text: 'Continuing.' },
  ] });
  const once = poll(sent);
  assert.deepEqual(once.items.map((item: any) => item.id), ['rollout-90', 'rollout-91']);
  assert.deepEqual(poll(once).items.map((item: any) => item.id), ['rollout-90', 'rollout-91']);
});

test('echo words are the helm\'s: attachment lines, image chips and whitespace runs do not count', () => {
  assert.equal(echoCore('look at this\n\nAttached image "photo.jpg": /home/example/.config/tiller/uploads/a.jpg'), 'look at this');
  assert.equal(echoCore('[Image #3]look at this\n\nAttached image "photo.jpg":'), 'look at this');
  assert.equal(echoCore('Attached image "b.jpg":[Image #4]just look\n\nAttached image "c.jpg":research it'), 'just look research it');
  assert.equal(sameAttachments('Attached image "shot.jpg": /up/x.jpg', 'Attached image "shot.jpg":[Image #1]'), true);
  assert.equal(sameAttachments('Attached image "shot.jpg": /up/x.jpg', '[Image #1]'), false, "a laptop's own image paste");
  assert.equal(sameAttachments('Attached image: /x/b.pdf', 'Attached image: /x/c.pdf'), false);
});

test('an undelivered correction marks its own bubble, not the message it corrected', () => {
  const user = (id: string, text: string, steered = false) => ({ id, type: 'userMessage', content: [{ type: 'text', text }], ...(steered ? { steered: true, steerDelivery: 'accepted' } : {}) });
  const items = [user('u1', 'Write a poem'), { id: 'a1', type: 'agentMessage', text: '…' }, user('s1', 'Try a shorter answer', true), user('s2', 'And rhyme it', true)];
  const state = { ...INITIAL, threadId: 'hermes-open', items, pos: Object.fromEntries(items.map((item, i) => [item.id, i])) } as any;
  const next = reduce(state, { t: 'events', events: [{ seq: 1, method: 'tiller/steerUndelivered', params: { threadId: 'hermes-open', text: 'Try a shorter answer' } }] });
  assert.equal(next.undeliveredSteer, 'Try a shorter answer');
  assert.deepEqual(next.items.map((item: any) => item.steerDelivery ?? null), [null, null, 'undelivered', 'accepted']);
  // Several queued corrections handed back joined mark each of them.
  const joined = reduce(state, { t: 'events', events: [{ seq: 1, method: 'tiller/steerUndelivered', params: { threadId: 'hermes-open', text: 'Try a shorter answer\n\nAnd rhyme it' } }] });
  assert.deepEqual(joined.items.map((item: any) => item.steerDelivery ?? null), [null, null, 'undelivered', 'undelivered']);
});
