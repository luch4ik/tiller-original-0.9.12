import test from 'node:test';
import assert from 'node:assert/strict';
import {notificationPayload, pendingNotifications, ThreadDirectory} from './pushEvents.js';
test('Hermes-compatible events notify without leaking questions or commands',()=>{
 for(const method of ['tiller/approvalRequested','tiller/clarifyRequested']){
  const payload=notificationPayload(method,{question:'secret',params:{command:'secret'}},false);
  assert.ok(payload);assert.equal(JSON.stringify(payload).includes('secret'),false);
 }
 assert.equal(notificationPayload('turn/completed',{},false),null);
 assert.equal(notificationPayload('turn/completed',{turn:{status:'completed'}},true)?.title,'Turn finished');
 assert.equal(notificationPayload('item/updated',{},true),null);
});

test('a scheduled update notifies, present or away, one notification per delivery', () => {
  const delivery = { threadId: 'hermes-scheduled', id: 7126, title: 'Scheduled update', body: 'Garden watered.' };
  for (const away of [false, true]) {
    assert.deepEqual(notificationPayload('tiller/delivery', delivery, away),
      { title: 'Scheduled update', body: 'Garden watered.', tag: 'tiller-delivery-7126', threadId: 'hermes-scheduled' });
  }
  assert.notEqual(notificationPayload('tiller/delivery', { ...delivery, id: 7127 }, true)?.tag, 'tiller-delivery-7126');
  assert.equal(notificationPayload('tiller/delivery', { threadId: 'hermes-x' }, true)?.title, 'Hermes update');
});

test('background process receipts never notify: the agent reports the result in its own turn', () => {
  for (const away of [false, true]) {
    for (const [title, body] of [
      ['Background job proc_610becbb9ec1', 'Background process finished (exit 0). This confirms process completion, not the success of every upstream job.'],
      ['Background job proc_a6b01647be67', 'Background process failed (exit 255). The command was not restarted.'],
      [' background process proc_1 ', 'Tracking was interrupted; completion could not be verified.'],
    ]) {
      assert.equal(notificationPayload('tiller/delivery', { threadId: 'hermes-a', id: 9, title, body }, away), null, title);
    }
  }
  // Only the receipt head is plumbing: a scheduled update that mentions a background job still notifies.
  assert.equal(notificationPayload('tiller/delivery', { threadId: 'hermes-a', id: 10, title: 'Scheduled update', body: 'Background job finished: 3 new listings.' }, true)?.tag, 'tiller-delivery-10');
});

test('every notification names the conversation a tap opens; the digest turn raises its own', () => {
  // Hermes and Claude put threadId on the event, Codex inside its approval params.
  assert.equal(notificationPayload('tiller/approvalRequested', { id: 1, threadId: 'hermes-a', params: { threadId: 'hermes-a', command: 'ls' } }, false)?.threadId, 'hermes-a');
  assert.equal(notificationPayload('tiller/approvalRequested', { id: 2, method: 'item/commandExecution/requestApproval', params: { threadId: 'codex-b' } }, false)?.threadId, 'codex-b');
  assert.equal(notificationPayload('tiller/clarifyRequested', { id: 3, threadId: 'claude-c', question: 'secret' }, false)?.threadId, 'claude-c');
  assert.deepEqual(notificationPayload('turn/completed', { threadId: 'hermes-d', turn: { id: 'hermes-turn-x', status: 'completed' } }, true),
    { title: 'Turn finished', body: 'Open this conversation for the result.', tag: 'tiller-turn-hermes-d', kind: 'turn', threadId: 'hermes-d' });
  assert.equal('threadId' in notificationPayload('tiller/approvalRequested', {}, false)!, false);
  assert.equal(notificationPayload('turn/completed', { threadId: 'hermes-d', turn: { id: 'hermes-turn-digest-5f0c', status: 'completed' } }, true), null);
});


test('live session notifications keep thread identity, separate tags and failure status', () => {
  const first = notificationPayload('turn/completed', { threadId: 'terminal-laptop-a', turn: { id: 't1', status: 'failed' } }, true)!;
  const second = notificationPayload('turn/completed', { threadId: 'terminal-laptop-b', turn: { id: 't1', status: 'completed' } }, true)!;
  assert.equal(first.title, 'Turn failed');
  assert.equal(first.threadId, 'terminal-laptop-a');
  assert.notEqual(first.tag, second.tag);
  assert.equal(notificationPayload('tiller/inputRequested', { threadId: 'terminal-laptop-a', id: 'question' }, false)?.title, 'Input needed');
});

test('turn cards name their session and collapse to one per thread, the latest replacing the one before', () => {
  const names = new ThreadDirectory();
  // The laptop's inventory, relayed by the bridge: titles from the session namer, `ours` for Tiller's own processes.
  names.observe('tiller/sessions', { sessions: [
    { id: 'claude-laptop-a1', title: 'raw first prompt', agentName: 'Fix the login redirect', ours: false, live: { state: 'busy' } },
    { id: 'terminal-laptop-pane-3', title: 'tiller-dev', ours: false },
    { id: 'claude-laptop-b2', title: 'Phone-started thread', ours: true },
    { id: 'hermes-not-a-session', title: 'ignored' },
  ] });
  const thread = (id: string) => names.get(id);
  const turn = (threadId: string, id: string, status = 'completed') =>
    notificationPayload('turn/completed', { threadId, turn: { id, status } }, true, { thread })!;

  const first = turn('claude-laptop-a1', 'turn-1');
  const next = turn('claude-laptop-a1', 'turn-2', 'failed');
  assert.equal(first.title, 'Turn finished · Fix the login redirect');
  assert.equal(next.title, 'Turn failed · Fix the login redirect');
  assert.equal(first.tag, 'tiller-turn-claude-laptop-a1');
  assert.equal(next.tag, first.tag, 'a later turn in the same session replaces its card');
  assert.equal(first.session, true);
  assert.equal(first.kind, 'turn');
  assert.match(first.body, /Laptop session/);
  assert.equal(turn('terminal-laptop-pane-3', 'x').title, 'Turn finished · tiller-dev');
  // A Tiller-owned process is a conversation, not a watched session, even on the laptop.
  assert.equal(turn('claude-laptop-b2', 'y').session, undefined);
  assert.equal(names.get('hermes-not-a-session'), undefined);
  // Without any inventory, terminal panes and laptop sessions still count as watched sessions.
  assert.equal(notificationPayload('turn/completed', { threadId: 'terminal-x', turn: { id: 'z', status: 'completed' } }, true)?.session, true);
  assert.equal(notificationPayload('turn/completed', { threadId: 'hermes-x', turn: { id: 'z', status: 'completed' } }, true)?.session, undefined);
});

test('watched-session turn alerts can be switched off without silencing conversations or prompts', () => {
  const off = { sessionTurns: false };
  assert.equal(notificationPayload('turn/completed', { threadId: 'terminal-laptop-a', turn: { id: 't', status: 'completed' } }, true, off), null);
  assert.equal(notificationPayload('turn/completed', { threadId: 'hermes-a', turn: { id: 't', status: 'completed' } }, true, off)?.title, 'Turn finished');
  assert.equal(notificationPayload('tiller/inputRequested', { threadId: 'terminal-laptop-a', id: 'q' }, false, off)?.title, 'Input needed');
});

test('names follow renames, thread starts and RPC answers; a cleared name clears the title; the directory is bounded', () => {
  const names = new ThreadDirectory(3);
  names.observe('thread/started', { thread: { id: 'codex-1', name: '  Release   notes ' } });
  names.observe('thread/name/updated', { threadId: 'hermes-2', name: 'Garden plan' });
  names.observe('thread/name/updated', { threadId: 'codex-3', threadName: 'x'.repeat(200) });
  assert.equal(names.get('codex-1')?.name, 'Release notes');
  assert.equal(names.get('hermes-2')?.name, 'Garden plan');
  assert.equal(names.get('codex-3')?.name?.length, 60);
  assert.ok(names.get('codex-3')?.name?.endsWith('…'));
  names.observe('thread/name/updated', { threadId: 'hermes-2', name: null });
  assert.equal(names.get('hermes-2')?.name, undefined);
  names.observeResult('thread/list', { data: [{ id: 'hermes-4', name: 'Shopping list' }] });
  assert.equal(names.get('codex-1'), undefined, 'the longest-silent thread leaves first');
  assert.equal(names.get('hermes-4')?.name, 'Shopping list');
  names.observeResult('thread/resume', { thread: { id: 'hermes-5', name: 'Taxes' } });
  assert.equal(names.get('hermes-5')?.name, 'Taxes');
  const approval = notificationPayload('tiller/approvalRequested', { id: 9, threadId: 'hermes-5', params: { command: 'rm -rf secret' } }, false, { thread: id => names.get(id) })!;
  assert.equal(approval.title, 'Approval needed · Taxes');
  assert.equal(approval.tag, 'tiller-approval-hermes-5-9', 'names never change a prompt tag');
  assert.equal(JSON.stringify(approval).includes('secret'), false);
});

test('pending prompts come back as the same notifications the helm raised for them', () => {
  const codex = { id: 4, method: 'item/commandExecution/requestApproval', params: { threadId: 'codex-a', command: 'secret' }, receivedAt: 'x' };
  const hermes = { id: 5, method: 'hermes/approval', params: { threadId: 'hermes-b', command: 'secret' } };
  const clarify = { id: 6, threadId: 'claude-c', question: 'secret?', choices: null, multiSelect: false };
  const pending = pendingNotifications([codex, hermes], [clarify]);
  assert.deepEqual(pending.map(p => p.tag), ['tiller-approval-codex-a-4', 'tiller-approval-hermes-b-5', 'tiller-clarify-claude-c-6']);
  // Exactly the tag the live event produced, so the phone can tell a prompt it already showed.
  assert.equal(pending[0].tag, notificationPayload('tiller/approvalRequested', codex, false)!.tag);
  assert.equal(pending[2].tag, notificationPayload('tiller/clarifyRequested', clarify, false)!.tag);
  assert.equal(pending[1].threadId, 'hermes-b');
  assert.equal(JSON.stringify(pending).includes('secret'), false);
});

test('a Hermes approval re-announced after a helm restart keeps its notification tag', () => {
  // Same gateway approval, two helm boots: the local ids differ, the gateway key does not.
  const before = notificationPayload('tiller/approvalRequested', { id: 7_000_101, key: 'hermes-run-1-ap-9', threadId: 'hermes-x', params: { threadId: 'hermes-x' } }, true)!;
  const after = notificationPayload('tiller/approvalRequested', { id: 7_400_003, key: 'hermes-run-1-ap-9', threadId: 'hermes-x', params: { threadId: 'hermes-x' } }, true)!;
  assert.equal(before.tag, after.tag);
  const pending = pendingNotifications([{ id: 7_400_003, key: 'hermes-run-1-ap-9', method: 'hermes/approval', params: { threadId: 'hermes-x' } }], []);
  assert.equal(pending[0].tag, after.tag, 'the pending list names it exactly as the live event did');
});
