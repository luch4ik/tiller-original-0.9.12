import assert from 'node:assert/strict';
import test from 'node:test';
import { backgroundHistory } from './backgroundHistory.js';
const tick = () => new Promise(resolve => setImmediate(resolve));
test('slow laptop discovery returns cached history immediately and refreshes single-flight', async () => {
  let finish!: (rows: string[]) => void;
  let calls = 0;
  const read = backgroundHistory(() => { calls++; return new Promise<string[]>(r => { finish = r; }); }, () => ['cached']);
  assert.deepEqual(read({}), ['cached']);
  await tick();
  assert.deepEqual(read({}), ['cached']);
  assert.equal(calls, 1);
  finish(['fresh']);
  await tick();
  assert.deepEqual(read({}), ['fresh']);
  assert.equal(calls, 1);
});
test('cold cache and failed discovery never reject conversation listing', async () => {
  const read = backgroundHistory(async () => { throw Error('offline'); }, () => []);
  assert.deepEqual(read({}), []);
  await tick();
  assert.deepEqual(read({}), []);
});
