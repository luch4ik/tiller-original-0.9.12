import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAllModels } from './modelChecks.js';

test('checks the whole snapshot sequentially, including beyond visible rows', async () => {
  let active = 0;
  const seen: number[] = [];
  await checkAllModels(Array.from({length: 75}, (_, i) => i), async model => {
    assert.equal(++active, 1);
    await Promise.resolve();
    active--;
    return model;
  }, () => false, (_, result) => seen.push(result));
  assert.equal(seen.length, 75);
  assert.equal(seen[74], 74);
});

test('stop lets the current check finish and starts no more', async () => {
  let stopped = false;
  const seen: number[] = [];
  await checkAllModels([1,2,3], async model => { stopped = true; return model; },
    () => stopped, (_, result) => seen.push(result));
  assert.deepEqual(seen, [1]);
});
