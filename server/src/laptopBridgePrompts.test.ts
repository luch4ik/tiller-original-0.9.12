import assert from 'node:assert/strict';
import test from 'node:test';
import { LaptopBridge, laptopThreadId, localPromptId } from './laptopBridge.js';

const sid = 'claude-11111111-2222-4333-8444-555555555555';
const rid = laptopThreadId(sid);
const noUploads = { read(): Buffer { throw Error('Not an indexed upload'); } };
/** A Claude approval as claude.ts lists and broadcasts it: the thread only inside `params`. */
const approval = { id: 1_000_001, method: 'item/commandExecution/requestApproval', params: { threadId: sid, command: 'ls' }, receivedAt: '2026-10-24T12:00:00Z' };
/** A live terminal's question as liveQuestions.ts lists it. */
const question = { id: 2_345_678_901, threadId: sid, question: 'Which color?', choices: ['Red', 'Blue'], multiSelect: false, header: 'Color',
  options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: null }] };

function laptop(state: { approvals: any[]; clarifies: any[]; down?: boolean }, calls: string[] = []) {
  return new LaptopBridge('http://laptop.test', 'test-secret', (async (url: string | URL | Request, init?: RequestInit) => {
    const route = new URL(String(url)).pathname;
    calls.push(`${init?.method ?? 'GET'} ${route}`);
    if (state.down) throw new Error('connect ECONNREFUSED');
    if (route === '/api/approvals') return Response.json({ approvals: state.approvals });
    if (route === '/api/clarifies') return Response.json({ clarifies: state.clarifies });
    return Response.json({ ok: true, submitted: true, waiting: 0 });
  }) as typeof fetch);
}

test('Claude approvals and live-terminal questions on laptop threads reach the VPS list with their fields', async () => {
  const bridge = laptop({ approvals: [approval, { id: 5, params: { threadId: 'hermes-x' } }], clarifies: [question] });
  const [row] = await bridge.prompts('approvals');
  assert.equal(row.params.threadId, rid, 'the nested thread is recognised and rewritten');
  assert.equal(localPromptId(row.id), approval.id);
  const [card] = await bridge.prompts('clarifies');
  assert.deepEqual({ ...card, id: localPromptId(card.id) }, { ...question, threadId: rid });
});

test('a laptop that misses the list deadline is answered from what it last reported, flagged partial', async () => {
  const state = { approvals: [approval], clarifies: [question], down: false };
  const bridge = laptop(state);
  assert.deepEqual((await bridge.promptList('clarifies')).partial, false);
  assert.deepEqual((await bridge.promptList('approvals')).partial, false);
  state.down = true;
  const cached = await bridge.promptList('clarifies');
  assert.equal(cached.partial, true);
  assert.deepEqual(cached.rows.map((row) => localPromptId(row.id)), [question.id]);
  const notices: Array<{ method: string; params: any }> = [];
  bridge.start((method, params) => notices.push({ method, params }));
  bridge.stop();
  // The event stream keeps the cache current while lists fail.
  (bridge as any).frame(`data: ${JSON.stringify({ method: 'tiller/clarifyResolved', params: { id: question.id } })}`);
  (bridge as any).frame(`data: ${JSON.stringify({ method: 'tiller/approvalRequested', params: { ...approval, id: 1_000_002 } })}`);
  assert.deepEqual((await bridge.promptList('clarifies')).rows, []);
  assert.deepEqual((await bridge.promptList('approvals')).rows.map((row) => localPromptId(row.id)).sort(), [approval.id, 1_000_002]);
  assert.deepEqual(notices.map((notice) => notice.method), ['tiller/clarifyResolved', 'tiller/approvalRequested']);
  assert.equal(notices[1].params.params.threadId, rid, 'a Claude approval is forwarded by its nested thread');
  (bridge as any).frame(`data: ${JSON.stringify({ method: 'tiller/approvalResolved', params: { id: 999 } })}`);
  assert.equal(notices.length, 2, 'a resolution for a prompt the VPS never saw is not forwarded');
});

test('a reconnect turns what changed on the laptop meanwhile into ordinary prompt events', async () => {
  const state = { approvals: [approval], clarifies: [question] };
  const bridge = laptop(state);
  await bridge.prompts('approvals');
  await bridge.prompts('clarifies');
  const notices: Array<{ method: string; params: any }> = [];
  (bridge as any).notify = (method: string, params: any) => notices.push({ method, params });
  state.approvals = [];
  state.clarifies = [question, { ...question, id: 2_345_678_902, question: 'Which size?' }];
  await (bridge as any).refreshPrompts((bridge as any).reconnectGeneration);
  assert.deepEqual(notices.map((notice) => [notice.method, localPromptId(notice.params.id)]), [
    ['tiller/approvalResolved', approval.id],
    ['tiller/clarifyRequested', 2_345_678_902],
  ]);
});

test('an answered laptop prompt leaves the cache; steering and mode switches cross the bridge', async () => {
  const calls: string[] = [];
  const bridge = laptop({ approvals: [], clarifies: [question] }, calls);
  const [card] = await bridge.prompts('clarifies');
  assert.deepEqual(await bridge.answer('clarifies', card.id, { answer: 'Red' }, noUploads), { ok: true, submitted: true, waiting: 0 });
  assert.equal(calls.at(-1), `POST /api/clarifies/${question.id}`);
  (bridge as any).request = async () => { throw new Error('connect ECONNREFUSED'); };
  assert.deepEqual((await bridge.promptList('clarifies')).rows, []);
  (bridge as any).request = async () => Response.json({ result: {} });
  await bridge.rpc('turn/steer', { threadId: rid, input: [{ type: 'text', text: 'also this' }] }, noUploads);
  await bridge.rpc('thread/setMode', { threadId: rid, mode: 'plan' }, noUploads);
  await assert.rejects(bridge.rpc('command/exec', { threadId: rid }, noUploads), /Unsupported/);
});
