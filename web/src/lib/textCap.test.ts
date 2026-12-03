import assert from 'node:assert/strict';
import test from 'node:test';
import { capText, kilobytes, TEXT_CAP, TEXT_CAP_MAX } from './textCap.js';

test('short text passes through untouched', () => {
  const text = 'x'.repeat(TEXT_CAP);
  assert.deepEqual(capText(text), { text, hidden: 0 });
  assert.deepEqual(capText(''), { text: '', hidden: 0 });
});

test('oversized text keeps its head and tail and counts what was cut', () => {
  const text = 'H'.repeat(20_000) + 'T'.repeat(20_000);
  const capped = capText(text);
  assert.equal(capped.hidden, text.length - TEXT_CAP);
  assert.ok(capped.text.startsWith('H'.repeat(TEXT_CAP / 2)));
  assert.ok(capped.text.endsWith('T'.repeat(TEXT_CAP / 2)));
  assert.match(capped.text, /⋯/);
  assert.ok(capped.text.length < TEXT_CAP + 8);
});

test('show-all still stops at the hard ceiling', () => {
  const text = 'a'.repeat(TEXT_CAP_MAX * 2);
  const capped = capText(text, TEXT_CAP_MAX);
  assert.equal(capped.hidden, TEXT_CAP_MAX);
  assert.ok(capped.text.length < TEXT_CAP_MAX + 8);
  assert.equal(capText(text.slice(0, TEXT_CAP_MAX), TEXT_CAP_MAX).hidden, 0);
});

test('hidden counts read as whole kilobytes, never zero', () => {
  assert.equal(kilobytes(100), '1 KB');
  assert.equal(kilobytes(3 * 1024), '3 KB');
  assert.equal(kilobytes(1024 * 1024), '1024 KB');
});
