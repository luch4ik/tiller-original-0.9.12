import test from 'node:test';
import assert from 'node:assert/strict';
import { modelFromEntries, modelFromTranscriptTail } from './sessions.js';

test('a session names the model of its newest reply, never a configured label', () => {
  const rows = [
    { type: 'assistant', message: { model: 'claude-opus-5', content: [] } },
    { type: 'user', message: { content: 'hi' } },
    { type: 'assistant', message: { model: 'claude-fable-5-1', content: [] } },
    { type: 'assistant', parent_tool_use_id: 'x', message: { model: 'claude-haiku-4-5', content: [] } }, // sidechain
    { type: 'assistant', message: { model: '<synthetic>', content: [] } },
  ];
  assert.equal(modelFromEntries(rows), 'claude-fable-5-1');
  assert.equal(modelFromEntries([{ type: 'user', message: { content: 'x' } }]), null);
  const tail = '{"type":"assistant","message":{"model":"torn-first-l\n' + rows.map(r => JSON.stringify(r)).join('\n') + '\n';
  assert.equal(modelFromTranscriptTail(tail), 'claude-fable-5-1');
});
