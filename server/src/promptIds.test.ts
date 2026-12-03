import assert from 'node:assert/strict';
import test from 'node:test';
import { BOOT_SECONDS, promptIdCounter } from './promptIds.js';

test('prompt ids start at a per-boot offset inside their range and never leave it', () => {
  const next = promptIdCounter(7_000_000, 1_000_000, 1_792_841_522);
  assert.equal(next(), 7_000_000 + (1_792_841_522 % 1_000_000));
  assert.equal(next(), 7_000_000 + (1_792_841_522 % 1_000_000) + 1);
  // Wraps inside the range instead of running into the next engine's.
  const edge = promptIdCounter(8_000_000, 1_000_000, 999_999);
  assert.deepEqual([edge(), edge(), edge()], [8_999_999, 8_000_000, 8_000_001]);
  assert.ok(Number.isSafeInteger(BOOT_SECONDS) && BOOT_SECONDS > 1_700_000_000);
  assert.throws(() => promptIdCounter(1, 0), /Invalid prompt id range/);
});

test('a helm restarted later never hands a card held from the last process to a different prompt', () => {
  // The old process booted at t, minted a prompt a second for an hour; the
  // deploy restarts the helm the moment it stops.
  const boot = 1_792_841_522;
  const old = promptIdCounter(7_000_000, 1_000_000, boot);
  const held = new Set(Array.from({ length: 3600 }, () => old()));
  const restarted = promptIdCounter(7_000_000, 1_000_000, boot + 3600);
  for (let i = 0; i < 3600; i++) assert.equal(held.has(restarted()), false);
  // Only two boots in the same second share a start, and a process that lived under a second held nothing.
  assert.equal(promptIdCounter(7_000_000, 1_000_000, boot)(), promptIdCounter(7_000_000, 1_000_000, boot)());
});
