import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSessionNaming } from './sessionNaming.js';

const settings = { enabled: true, configured: true, model: 'deepseek-v4.1-flash',
  models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }], pending: 2, error: null };

test('naming settings preserve the selected model and explicit failure', () => {
  assert.deepEqual(parseSessionNaming(settings), settings);
  assert.equal(parseSessionNaming({ ...settings, error: 'Selected naming model unavailable' }).error, 'Selected naming model unavailable');
});

test('malformed naming responses cannot become a successful disabled state', () => {
  for (const value of [null, {}, { ...settings, enabled: 'false' }, { ...settings, model: 'different-model' },
    { ...settings, models: [null] }, { ...settings, pending: -1 }, { ...settings, error: {} }]) {
    assert.throws(() => parseSessionNaming(value));
  }
});
