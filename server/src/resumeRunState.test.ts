/**
 * A re-read says whether the thread's turn is still running (2026-10-24 audit, finding 3).
 * A phone that left mid-stream lost the buffered `turn/completed`; its re-read could not repair
 * "Working…" for Claude and Codex threads, whose resume replies did not say — Hermes' always did.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeEngine } from './claude.js';
import { codexHistory, codexRunState, codexThreadForClients } from './codexHistory.js';

function engineWithChild() {
  const engine = new ClaudeEngine(null);
  const { id } = engine.startThread({ cwd: null });
  const thread = (engine as any).threads.get(id);
  thread.proc = {
    killed: false, exitCode: null, signalCode: null,
    stdin: { destroyed: false, writableEnded: false, write: () => true, end: () => {} },
    kill: () => true,
  };
  return { engine, id, event: (value: unknown) => (engine as any).onEvent(thread, value) };
}

test('the Claude engine names its running turn, and says so once it ended', () => {
  const { engine, id, event } = engineWithChild();
  assert.deepEqual(engine.runState(id), { running: false, activeTurnId: null });
  const { turnId } = engine.startTurn(id, 'hello');
  assert.deepEqual(engine.runState(id), { running: true, activeTurnId: turnId });
  event({ type: 'result', subtype: 'success' });
  assert.deepEqual(engine.runState(id), { running: false, activeTurnId: null });
  assert.deepEqual(engine.runState('claude-00000000-0000-4000-8000-000000000000'), { running: false, activeTurnId: null },
    'a thread this engine does not run is not running here');
});

test('codex runtime status becomes the run verdict on resume and read replies', async () => {
  const running = { id: 't', model: 'gpt', status: { type: 'active', activeFlags: [] },
    turns: [{ id: 'a', status: 'completed', items: [] }, { id: 'b', status: 'inProgress', items: [] }] };
  const shaped: any = codexThreadForClients({ thread: running });
  assert.equal(shaped.thread.running, true);
  assert.equal(shaped.thread.activeTurnId, 'b');
  assert.equal(shaped.thread.codexModel, 'gpt', 'the model rename still happens');
  assert.equal('model' in shaped.thread, false);

  const idle: any = codexThreadForClients({ thread: { id: 't', status: { type: 'idle' }, turns: [{ id: 'a', status: 'inProgress', items: [] }] } });
  assert.equal(idle.thread.running, false, "codex's runtime status outranks a stale inProgress turn from a dead process");
  assert.equal(idle.thread.activeTurnId, null);

  assert.deepEqual(codexRunState({ status: { type: 'active', activeFlags: ['waitingOnApproval'] }, turns: [] }), { running: true, activeTurnId: null });
  assert.equal(codexRunState({ id: 't' }), null, 'an older codex that does not say leaves the clients to the turn statuses');
  assert.deepEqual(codexThreadForClients({ thread: { id: 't' } }), { thread: { id: 't' } });

  const rpc = async (method: string) => method === 'thread/resume'
    ? { thread: { id: 't', status: { type: 'active', activeFlags: [] }, turns: [{ id: 'live', status: 'inProgress', items: [] }] } }
    : null;
  const resumed: any = await codexHistory(rpc, 'thread/resume', { threadId: 't' });
  assert.equal(resumed.thread.running, true);
  assert.equal(resumed.thread.activeTurnId, 'live');
});
