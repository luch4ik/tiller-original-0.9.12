import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateWatch, pushBlurb } from './pwa.js';

test('push copy says what to do instead of "not supported"', () => {
  const desktop = { ios: false, standalone: false, secure: true };
  const iphoneTab = { ios: true, standalone: false, secure: true };
  const iphoneApp = { ios: true, standalone: true, secure: true };
  assert.match(pushBlurb('unsupported', iphoneTab), /Add to Home Screen/);
  assert.match(pushBlurb('unsupported', iphoneApp), /iOS 16\.4/);
  assert.match(pushBlurb('unsupported', { ...desktop, secure: false }), /https/);
  assert.match(pushBlurb('unsupported', desktop), /does not support/);
  assert.match(pushBlurb('blocked', iphoneApp), /iOS Settings/);
  assert.match(pushBlurb('blocked', desktop), /site settings/);
  assert.match(pushBlurb('on', desktop), /Approvals always notify/);
  assert.match(pushBlurb(null, desktop), /Checking/);
});

test('the update watch asks rarely, never twice at once, and stops once an update is known', async () => {
  let clock = 0;
  let calls = 0;
  let answer: 'available' | 'current' = 'current';
  const watch = createUpdateWatch(async () => { calls++; return answer; }, 1000, () => clock);
  let woke = 0;
  watch.subscribe(() => woke++);
  await Promise.all([watch.poke(), watch.poke()]);
  assert.equal(calls, 1, 'focus and visibility arriving together check once');
  clock = 500; await watch.poke();
  assert.equal(calls, 1, 'inside the gap');
  clock = 1500; answer = 'available'; await watch.poke();
  assert.equal(calls, 2); assert.equal(watch.available, true); assert.equal(woke, 1);
  clock = 5000; await watch.poke();
  assert.equal(calls, 2, 'no more checks once an update is waiting');
});

test('a failed check is quiet and retried on a later foregrounding', async () => {
  let clock = 0;
  let fail = true;
  let calls = 0;
  const watch = createUpdateWatch(async () => { calls++; if (fail) throw new Error('offline'); return 'available'; }, 1000, () => clock);
  await watch.poke();
  assert.equal(watch.available, false);
  clock = 2000; fail = false; await watch.poke();
  assert.equal(calls, 2); assert.equal(watch.available, true);
});
