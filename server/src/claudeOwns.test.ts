import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudeEngine } from './claude.js';

test('claude thread ids are UUID-shaped only: nothing that could become an argv flag or a path', () => {
  const claude = new ClaudeEngine();
  assert.equal(claude.owns('claude-4b1d2c3e-1111-2222-3333-444455556666'), true);
  assert.equal(claude.owns('claude-4B1D2C3E-1111-2222-3333-444455556666'), true);
  for (const bad of ['claude-', 'claude---dangerously-skip-permissions', 'claude---settings={"hooks":{}}', 'claude-../../x', 'claude-4b1d2c3e', 'claude-4b1d2c3e-1111-2222-3333-444455556666 --foo', 42, null, 'hermes-x']) {
    assert.equal(claude.owns(bad), false, String(bad));
  }
});
