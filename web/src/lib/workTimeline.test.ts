import test from 'node:test';
import assert from 'node:assert/strict';
import { splitWork } from './workTimeline';

test('thinking, commentary and tools stay chronological above the final answer', () => {
  const rows = [
    { id: 'r', type: 'reasoning' },
    { id: 'a', type: 'agentMessage', text: 'Checking the data.' },
    { id: 't', type: 'mcpToolCall' },
    { id: 'r2', type: 'reasoning' },
    { id: 'answer', type: 'agentMessage', text: 'The result.' },
  ];
  const result = splitWork(rows);
  assert.deepEqual(result.work.map(item => item.id), ['r', 'a', 't', 'r2']);
  assert.deepEqual(result.answer.map(item => item.id), ['answer']);
  assert.deepEqual(splitWork([{ id: 'c', type: 'agentMessage', phase: 'commentary' }]).answer, []);
  assert.equal(splitWork([{ id: 'reply', type: 'agentMessage' }]).answer.length, 1);
});
