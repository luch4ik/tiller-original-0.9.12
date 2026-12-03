import test from 'node:test';
import assert from 'node:assert/strict';
import { subduedSession } from './sessionRecency';
test('session greying starts after fifteen minutes and keeps selection emphasized', () => {
  const now = 1789821089000;
  assert.equal(subduedSession(now / 1000 - 900, now), false);
  assert.equal(subduedSession(now / 1000 - 901, now), true);
  assert.equal(subduedSession(now / 1000 - 901, now, true), false);
  assert.equal(subduedSession(now / 1000 + 60, now), false);
  assert.equal(subduedSession(0, now), true);
});
