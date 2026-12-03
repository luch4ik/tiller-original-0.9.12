import assert from 'node:assert/strict';
import test from 'node:test';
import { assertFreshHomeSnapshot } from './homeSnapshot.js';

test('accepts a recent bridge observation, even when served from its cache', () => {
  assert.doesNotThrow(() => assertFreshHomeSnapshot({ observed_at: 1000 }, 1_060_000));
});

test('rejects stale, missing, invalid and future bridge observations', () => {
  for (const body of [{}, { observed_at: 0 }, { observed_at: NaN },
    { observed_at: '1000' }, { observed_at: 1000 }, { observed_at: 99999 },
    { observed_at: 2000, stale: true }]) {
    assert.throws(() => assertFreshHomeSnapshot(body, 2_000_000), /Live device status is unavailable/);
  }
});
