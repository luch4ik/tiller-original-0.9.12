import assert from 'node:assert/strict';
import test from 'node:test';
import { InventoryMemo } from './inventoryMemo.js';

test('slow inventory builds remain single flight and freshness starts at completion', async () => {
  let now = 0, calls = 0;
  let release!: (value: string) => void;
  const memo = new InventoryMemo<string>(2000, () => now);
  const build = () => { calls++; return new Promise<string>(resolve => { release = resolve; }); };
  const first = memo.get(build);
  await Promise.resolve();
  now = 100_000;
  const second = memo.get(build);
  assert.equal(calls, 1);
  release('first');
  assert.deepEqual(await Promise.all([first, second]), ['first', 'first']);
  now += 1999;
  assert.equal(await memo.get(build), 'first');
  assert.equal(calls, 1);
  now += 2;
  assert.equal(await memo.get(build), 'first', 'stale value remains available during refresh');
  assert.equal(calls, 2);
  memo.clear();
  const fresh = memo.get(build, true);
  assert.equal(calls, 2, 'invalidation does not fork the in-flight build');
  release('second');
  assert.equal(await fresh, 'second');
});

test('a failed background refresh keeps the last completed inventory', async () => {
  const memo = new InventoryMemo<string>(2000);
  assert.equal(await memo.get(async () => 'good'), 'good');
  memo.clear();
  await assert.rejects(memo.get(async () => { throw Error('unavailable'); }, true), /unavailable/);
  assert.equal(await memo.get(async () => 'new'), 'good');
});
