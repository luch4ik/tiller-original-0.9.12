import assert from 'node:assert/strict';
import test from 'node:test';
import { HermesEngine } from './hermes.js';

test('hermes thread ids are opaque tokens, never URL steering', () => {
  const hermes = new HermesEngine();
  assert.equal(hermes.owns('hermes-tiller-abc123-xy9z'), true);
  assert.equal(hermes.owns('hermes-4b1d2c3e-1111-2222-3333-444455556666'), true);
  assert.equal(hermes.owns('hermes-model.v2'), true);
  for (const bad of ['hermes-', 'hermes-../../v1/admin/keys#', 'hermes-a/b', 'hermes-a?x=1', 'hermes-a..b', 'hermes-%2e%2e', 'claude-x', 42]) {
    assert.equal(hermes.owns(bad), false, String(bad));
  }
});
