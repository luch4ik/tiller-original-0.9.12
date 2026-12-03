import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

// The queue's state directory is selected at module load, so isolate this
// suite before importing it. No production state is touched by the test.
const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-claude-queue-'));
process.env.TILLER_STATE_DIR = stateDir;
const { ClaudeQueue } = await import('./claudeQueue.js');

test('ClaudeQueue persists, preserves order, and cancels by thread', () => {
  const first = new ClaudeQueue();
  const a = first.enqueue('claude-a', ' first ', 'client-a');
  const b = first.enqueue('claude-a', 'second', 'client-b');
  first.enqueue('claude-b', 'other', 'client-c');

  assert.deepEqual(first.list('claude-a').map((row) => row.text), ['first', 'second']);
  assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'claude-queue.json'), 'utf8')).length, 3);

  const afterRestart = new ClaudeQueue();
  assert.deepEqual(afterRestart.list('claude-a').map((row) => row.id), [a.id, b.id]);
  assert.equal(afterRestart.remove(a.id, 'claude-b'), null);
  assert.equal(afterRestart.remove(a.id, 'claude-a')?.id, a.id);
  assert.deepEqual(afterRestart.list('claude-a').map((row) => row.text), ['second']);
  afterRestart.removeThread('claude-b');
  assert.equal(afterRestart.list('claude-b').length, 0);

  const beforeFailedWrite = afterRestart.list();
  rmSync(stateDir, { recursive: true, force: true });
  writeFileSync(stateDir, 'not a directory');
  assert.throws(() => afterRestart.enqueue('claude-a', 'must stay in the draft'));
  assert.deepEqual(afterRestart.list(), beforeFailedWrite);
  rmSync(stateDir, { force: true });
});
