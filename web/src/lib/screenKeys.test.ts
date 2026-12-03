import test from 'node:test';
import assert from 'node:assert/strict';
import { keysymFor, keysymsForText, NAMED_KEYS } from './screenKeys';

test('typed text becomes one keysym per character, newlines as Return', () => {
  assert.deepEqual(keysymsForText('ab\n'), [0x61, 0x62, 0xff0d]);
  assert.equal(keysymFor('é'.codePointAt(0)!), 0xe9);
  // Beyond Latin-1, X uses 0x01000000 + code point: Hebrew shin, Cyrillic zhe.
  assert.deepEqual(keysymsForText('שж'), [0x010005e9, 0x01000436]);
});

test('named phone keys use the X keysyms noVNC and wayvnc expect', () => {
  assert.equal(NAMED_KEYS.Backspace, 0xff08);
  assert.equal(NAMED_KEYS.Enter, 0xff0d);
  assert.equal(NAMED_KEYS.Escape, 0xff1b);
});
