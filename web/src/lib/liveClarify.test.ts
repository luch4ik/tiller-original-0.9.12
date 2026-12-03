import test from 'node:test';
import assert from 'node:assert/strict';
import { LAPTOP_PROMPT_OFFSET, parseClarify, withHeldLaptopPrompts } from './protocol';

test('a live terminal question carries its header and option descriptions; older rows parse as before', () => {
  assert.deepEqual(parseClarify({
    id: 2_345_678_901, threadId: 'claude-abc', question: 'Which color?', choices: ['Red', 'Blue', 'Green'], multiSelect: true, header: 'Color',
    options: [{ label: 'Red', description: 'A warm color' }, { label: 'Blue', description: null }, { label: 'Gone', description: 'not a choice' }],
  }), {
    id: 2_345_678_901, threadId: 'claude-abc', question: 'Which color?', choices: ['Red', 'Blue', 'Green'], multiSelect: true,
    header: 'Color', details: { Red: 'A warm color' },
  });
  assert.deepEqual(parseClarify({ id: 9_000_001, threadId: 'claude-x', question: 'Which file?', choices: ['a.ts'], multiSelect: false }),
    { id: 9_000_001, threadId: 'claude-x', question: 'Which file?', choices: ['a.ts'], multiSelect: false });
  assert.deepEqual(parseClarify({ id: 1, question: 'q', header: '  ', options: 'nope' }), { id: 1, threadId: null, question: 'q', choices: null, multiSelect: false });
});

test('a partial prompt list keeps the laptop prompts this tab holds, a complete one replaces them', () => {
  const laptop = { id: -LAPTOP_PROMPT_OFFSET - 7, question: 'still waiting on the laptop' };
  const local = { id: 9_000_002, question: 'answered meanwhile' };
  const fresh = { id: 9_000_003, question: 'new' };
  assert.deepEqual(withHeldLaptopPrompts({ rows: [fresh], partial: true }, [laptop, local]), [fresh, laptop]);
  assert.deepEqual(withHeldLaptopPrompts({ rows: [fresh, laptop], partial: true }, [laptop]), [fresh, laptop], 'never doubled');
  assert.deepEqual(withHeldLaptopPrompts({ rows: [fresh], partial: false }, [laptop, local]), [fresh]);
});
