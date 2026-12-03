import assert from 'node:assert/strict';
import test from 'node:test';
import { toolArgumentsText, toolEvidenceText, toolInputPreview } from './toolPresentation.js';

test('arguments are indented without dropping text or other fields', () => {
  const args = { text: 'hello', limit: 4, options: { enabled: false } };
  assert.equal(toolArgumentsText(JSON.stringify(args)), JSON.stringify(args, null, 2));
  assert.equal(toolArgumentsText('{incomplete'), '{incomplete');
});

test('results unwrap content blocks and preserve falsy and long output', () => {
  const text = 'result\n'.repeat(500);
  assert.equal(toolEvidenceText([{ type: 'text', text }]), text);
  assert.equal(toolEvidenceText(false), 'false');
  assert.equal(toolEvidenceText(0), '0');
  assert.equal(toolEvidenceText(null), '');
  assert.equal(toolEvidenceText({ nested: { ok: true } }), JSON.stringify({ nested: { ok: true } }, null, 2));
});

test('preview uses descriptive fields and leaves the original intact', () => {
  const args = { cmd: 'rg\n  --files', secret: 'not a summary' };
  assert.equal(toolInputPreview(args), 'rg --files');
  assert.equal(args.cmd, 'rg\n  --files');
  assert.equal(toolInputPreview('{"path":"/src/app.ts"}'), '/src/app.ts');
  assert.equal(toolInputPreview({ secret: 'not a summary' }), '');
});

test('evidence unwraps nested text blocks without escaped JSON walls', () => {
  const text = JSON.stringify([{ type: 'text', text: JSON.stringify({ answer: 42 }) }]);
  assert.equal(toolEvidenceText([{ type: 'text', text }]), '{\n  "answer": 42\n}');
});
