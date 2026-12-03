import assert from 'node:assert/strict';
import test from 'node:test';
import { codingProbeArgs, codingProbeAnswered, pingCodingModel } from './codingProbe.js';

test('coding probes pin models and use disposable restricted execution', () => {
  const codex = codingProbeArgs('codex', 'exact-model', 'NONCE');
  assert.ok(codex.includes('--ephemeral'));
  assert.equal(codex[codex.indexOf('--model') + 1], 'exact-model');
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only');
  const claude = codingProbeArgs('claude', 'exact-model', 'NONCE');
  assert.ok(claude.includes('--no-session-persistence'));
  assert.equal(claude[claude.indexOf('--tools') + 1], '');
});
test('only successful structured assistant replies pass, not echoed prompts', () => {
  const reply = { type: 'item.completed', item: { type: 'agent_message', text: 'NONCE' } };
  const done = { type: 'turn.completed' };
  const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n');
  assert.equal(codingProbeAnswered('codex', jsonl(reply, done), 'NONCE'), true);
  assert.equal(codingProbeAnswered('codex', jsonl(reply), 'NONCE'), false);
  assert.equal(codingProbeAnswered('codex', jsonl(reply, { type: 'turn.failed' }, done), 'NONCE'), false);
  assert.equal(codingProbeAnswered('codex', 'NONCE', 'NONCE'), false);
  assert.equal(codingProbeAnswered('claude', JSON.stringify({ type: 'result', result: 'NONCE' }), 'NONCE'), true);
  assert.equal(codingProbeAnswered('claude', JSON.stringify({ type: 'result', result: 'NONCE', is_error: true }), 'NONCE'), false);
});

test('an unavailable coding wrapper fails truthfully without crashing', async () => {
  const prior = process.env.TILLER_CODEX_BIN;
  process.env.TILLER_CODEX_BIN = '/bin/false';
  try {
    const result = await pingCodingModel('codex', 'exact-model');
    assert.equal(result.ok, false);
    assert.ok(result.ms !== null && result.ms >= 0);
  } finally {
    if (prior === undefined) delete process.env.TILLER_CODEX_BIN;
    else process.env.TILLER_CODEX_BIN = prior;
  }
});

test('an engine with no credential reports no-probe, not a failure', async () => {
  // The claude engine's OAuth store was blanked on 2026-09-07. A probe cannot
  // tell that apart from an outage, so it must not claim one: `ok: null` means
  // nothing was probed, and the UI stays out of the operator's way.
  const absent = await pingCodingModel('claude', 'claude-opus-5', () => false);
  assert.equal(absent.ok, null);
  assert.equal(absent.ms, null);
  assert.match(String(absent.note), /no credential/i);
  // The same engine WITH a credential still probes for real: the gate is the
  // credential, not the engine name.
  const prior = process.env.TILLER_CLAUDE_BIN;
  process.env.TILLER_CLAUDE_BIN = '/bin/false';
  try {
    const attempted = await pingCodingModel('claude', 'claude-opus-5', () => true);
    assert.equal(attempted.ok, false);
  } finally {
    if (prior === undefined) delete process.env.TILLER_CLAUDE_BIN;
    else process.env.TILLER_CLAUDE_BIN = prior;
  }
});
