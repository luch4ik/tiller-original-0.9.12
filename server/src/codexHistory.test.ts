import assert from 'node:assert/strict';
import test from 'node:test';
import { codexHistory, codexThreadForClients, pageCodexTurns, CODEX_TURN_PAGE } from './codexHistory.js';

type Call = { method: string; params: any };

function fakeCodex(answers: Record<string, (params: any) => unknown>) {
  const calls: Call[] = [];
  const rpc = async (method: string, params: unknown) => {
    calls.push({ method, params });
    const answer = answers[method];
    if (!answer) throw new Error(`unexpected ${method}`);
    return answer(params);
  };
  return { rpc, calls };
}

const turn = (id: string) => ({ id, items: [{ type: 'userMessage', id: `${id}-u` }], status: 'completed' });

test('a hydrated resume passes through, with the codex model renamed', async () => {
  const { rpc, calls } = fakeCodex({
    'thread/resume': () => ({ thread: { id: 't', model: 'gpt-5.6-sol', historyMode: 'paginated', turns: [turn('a')] }, turnsBackwardsCursor: 'c' }),
  });
  const result: any = await codexHistory(rpc, 'thread/resume', { threadId: 't' });
  assert.deepEqual(calls.map((c) => c.method), ['thread/resume']);
  assert.deepEqual(result.thread.turns.map((t: any) => t.id), ['a']);
  assert.equal(result.thread.model, undefined);
  assert.equal(result.thread.codexModel, 'gpt-5.6-sol');
});

test('a resume that stops hydrating gets its turns paged in, oldest first', async () => {
  const pages: Record<string, { data: unknown[]; nextCursor: string | null }> = {
    start: { data: [turn('a'), turn('b')], nextCursor: 'p2' },
    p2: { data: [turn('c')], nextCursor: null },
  };
  const { rpc, calls } = fakeCodex({
    'thread/resume': () => ({ thread: { id: 't', turns: [] }, turnsBackwardsCursor: 'opaque' }),
    'thread/turns/list': (params) => pages[params.cursor ?? 'start'],
  });
  const result: any = await codexHistory(rpc, 'thread/resume', { threadId: 't' });
  assert.deepEqual(result.thread.turns.map((t: any) => t.id), ['a', 'b', 'c']);
  const list = calls.filter((c) => c.method === 'thread/turns/list');
  assert.equal(list.length, 2);
  assert.deepEqual(list[0].params, { threadId: 't', sortDirection: 'asc', itemsView: 'full', limit: CODEX_TURN_PAGE });
  assert.equal(list[1].params.cursor, 'p2');
});

test('a refused full hydration is retried metadata-only, then paged', async () => {
  const { rpc, calls } = fakeCodex({
    'thread/resume': (params) => {
      if (!params.excludeTurns) throw new Error('Full-history hydration is no longer supported for paginated threads; use `excludeTurns: true`');
      return { thread: { id: 't', turns: [] }, turnsBackwardsCursor: null };
    },
    'thread/turns/list': () => ({ data: [turn('only')], nextCursor: null }),
  });
  const result: any = await codexHistory(rpc, 'thread/resume', { threadId: 't' });
  assert.deepEqual(calls.map((c) => c.method), ['thread/resume', 'thread/resume', 'thread/turns/list']);
  assert.equal(calls[1].params.excludeTurns, true);
  assert.deepEqual(result.thread.turns.map((t: any) => t.id), ['only']);
});

test('callers that page themselves, and empty threads, are left alone', async () => {
  const { rpc, calls } = fakeCodex({
    'thread/resume': () => ({ thread: { id: 't', turns: [] }, turnsBackwardsCursor: 'c' }),
    'thread/read': () => ({ thread: { id: 't', historyMode: 'paginated', preview: '', turns: [] } }),
  });
  await codexHistory(rpc, 'thread/resume', { threadId: 't', excludeTurns: true });
  await codexHistory(rpc, 'thread/read', { threadId: 't', includeTurns: true });
  await codexHistory(rpc, 'thread/read', { threadId: 't' });
  assert.deepEqual(calls.map((c) => c.method), ['thread/resume', 'thread/read', 'thread/read']);
});

test('other errors propagate unchanged', async () => {
  const { rpc } = fakeCodex({ 'thread/resume': () => { throw new Error('thread not found: t'); } });
  await assert.rejects(codexHistory(rpc, 'thread/resume', { threadId: 't' }), /thread not found/);
});

test('a read whose paging fails keeps the empty answer', async () => {
  const { rpc } = fakeCodex({
    'thread/read': () => ({ thread: { id: 't', historyMode: 'paginated', preview: 'hi', turns: [] } }),
    'thread/turns/list': () => { throw new Error('boom'); },
  });
  const result: any = await codexHistory(rpc, 'thread/read', { threadId: 't', includeTurns: true });
  assert.deepEqual(result.thread.turns, []);
});

test('paging stops on a missing cursor and tolerates odd pages', async () => {
  const { rpc } = fakeCodex({ 'thread/turns/list': () => ({ nextCursor: '' }) });
  assert.deepEqual(await pageCodexTurns(rpc, 't'), []);
  assert.equal(codexThreadForClients(null), null);
  assert.deepEqual(codexThreadForClients({ thread: { id: 't' } }), { thread: { id: 't' } });
});
