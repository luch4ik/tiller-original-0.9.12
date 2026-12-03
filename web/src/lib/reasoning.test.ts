import test from 'node:test';
import assert from 'node:assert/strict';
import { reasoningLabel, reasoningText, tailLines } from './reasoning';

test('a thinking row shows its streamed text once and says how long it took', () => {
  const row = { startedAtMs: 10_000, completedAtMs: 16_400, summary: ['the reply, relayed by an older helm'], content: ['weigh both branches'] };
  assert.equal(reasoningText(row), 'weigh both branches');
  assert.equal(reasoningLabel(row, false), 'Thought for 6 s');
  assert.equal(reasoningLabel(row, true), 'Thinking');
  assert.equal(reasoningLabel({ content: ['stored'] }, false), 'Thought');
  assert.equal(reasoningText({ summary: ['only this'] }), 'only this');
  assert.equal(reasoningText({}), '');
});

test('the live window keeps the newest lines and stops growing', () => {
  assert.equal(tailLines('a\n\nb\nc\nd\ne', 4), 'b\nc\nd\ne');
  assert.equal(tailLines('one', 4), 'one');
});
