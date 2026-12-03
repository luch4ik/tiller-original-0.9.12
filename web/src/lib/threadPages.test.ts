import test from 'node:test';
import assert from 'node:assert/strict';
import { listHermesThreads, listThreads } from './client';
import { isScheduledThread, mergeThreadPages, olderAfterRefresh, type ThreadSummary } from './protocol';

const row = (id: string, updatedAt = 0, extra: Partial<ThreadSummary> = {}): ThreadSummary => ({ id, title: id, updatedAt, cwd: null, tillerOwned: false, ...extra });

test('the drawer listing carries where older Hermes conversations continue, and pages on from it', async () => {
  const original = globalThis.fetch;
  const sent: any[] = [];
  try {
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      return new Response(JSON.stringify({ result: body.params.engine === 'hermes'
        ? { data: [{ id: 'hermes-older', name: 'Older chat', updatedAt: 5 }], nextCursor: '80' }
        : { data: [{ id: 'hermes-new', name: 'New chat', updatedAt: 9 }, { id: 'hermes-cron_job_1', name: 'free-near-shlomi', updatedAt: 8, scheduled: true }], hermesCursor: '40' } }));
    };
    const first = await listThreads();
    assert.equal(first.hermesCursor, '40');
    assert.deepEqual(first.rows.map((r) => [r.id, r.scheduled === true]), [['hermes-new', false], ['hermes-cron_job_1', true]]);
    const older = await listHermesThreads(first.hermesCursor!);
    assert.deepEqual(sent.at(-1), { method: 'thread/list', params: { engine: 'hermes', cursor: '40' } });
    assert.deepEqual(older.rows.map((r) => r.id), ['hermes-older']);
    assert.equal(older.hermesCursor, '80');
    // An older helm sends no cursor: no "load older" to offer.
    globalThis.fetch = async () => new Response(JSON.stringify({ result: { data: [] } }));
    assert.equal((await listThreads()).hermesCursor, null);
  } finally { globalThis.fetch = original; }
});

test('older pages follow the first page once each, and survive a refresh that pushed rows off it', () => {
  const first = [row('hermes-a', 10), row('claude-x', 9), row('hermes-b', 8)];
  const older = [row('hermes-b', 8), row('hermes-c', 5), row('hermes-d', 4)];
  assert.deepEqual(mergeThreadPages(first, older).map((r) => r.id), ['hermes-a', 'claude-x', 'hermes-b', 'hermes-c', 'hermes-d']);
  assert.equal(mergeThreadPages(first, []), first);
  // A new chat arrives: hermes-b drops off the first page and would sit in a
  // gap no cursor reads again; it stays, as do the paged rows.
  const fresh = [row('hermes-new', 11), row('hermes-a', 10), row('claude-x', 9)];
  const kept = olderAfterRefresh(first, older, fresh);
  assert.deepEqual(kept.map((r) => r.id), ['hermes-b', 'hermes-c', 'hermes-d']);
  assert.deepEqual(mergeThreadPages(fresh, kept).map((r) => r.id), ['hermes-new', 'hermes-a', 'claude-x', 'hermes-b', 'hermes-c', 'hermes-d']);
});

test('scheduled Hermes runs are known by the helm\'s flag or, from older helms, by their session id', () => {
  assert.equal(isScheduledThread(row('hermes-cron_3f41c4bcd344_20261024_113150')), true);
  assert.equal(isScheduledThread(row('hermes-anything', 0, { scheduled: true })), true);
  assert.equal(isScheduledThread(row('hermes-tiller-mvmd5wj9-c3nvin')), false);
  assert.equal(isScheduledThread(row('claude-cron_lookalike')), false);
});
