import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTv, validTvValue } from './tv.js';

const status = () => ({ id: 'samsung-tv', name: 'TV Samsung', readback: true, observedAt: Date.now(), available: true,
  power: 'on', volume: 12, muted: false, commands: [{ id: 'volume', label: 'Volume', group: 'volume', value: { type: 'integer', min: 0, max: 100 } }] });
test('TV capabilities require fresh identified status and bounded controls', () => {
  assert.equal(parseTv(status()).volume, 12);
  for (const patch of [{ id: 'another-tv' }, { observedAt: Date.now() - 180_000 }, { readback: false }, { commands: [...status().commands, ...status().commands] },
    { commands: [{ ...status().commands[0], value: { type: 'integer', min: 0, max: 1000 } }] }]) assert.throws(() => parseTv({ ...status(), ...patch }));
  assert.equal(parseTv({ ...status(), volume: '12', power: 'maybe' }).volume, null);
  assert.equal(parseTv({ ...status(), volume: '12', power: 'maybe' }).power, 'unknown');
});
test('TV control values match advertised explicit semantics', () => {
  const volume = parseTv(status()).commands[0];
  assert.equal(validTvValue(volume, 13), true);
  for (const value of [-1, 101, 1.5, true, undefined]) assert.equal(validTvValue(volume, value), false);
  assert.equal(validTvValue({ id: 'mute', label: 'Mute', group: 'volume', value: { type: 'boolean' } }, true), true);
  assert.equal(validTvValue({ id: 'home', label: 'Home', group: 'navigation' }, true), false);
  assert.equal(validTvValue({ id: 'home', label: 'Home', group: 'navigation' }), true);
});
