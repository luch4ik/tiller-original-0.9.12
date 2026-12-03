/** Hermes: a multimodal tool result's picture and the image a looking tool analysed show inline, without base64 on the wire. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hermesToolItem } from './hermes.js';
import { InlineMediaStore, inlineMediaStore, isInlineMediaPath } from './inlineMedia.js';

inlineMediaStore(new InlineMediaStore({ dir: null }));

const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'),
  Buffer.alloc(1300, 5), Buffer.from('0000000049454e44ae426082', 'hex'),
]).toString('base64');

test('a multimodal result keeps its JSON summary and shows the picture as a media part', () => {
  const envelope = JSON.stringify({ _multimodal: true, content: [
    { type: 'text', text: 'Image loaded into your context' },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
  ] });
  const item: any = hermesToolItem({ event: 'tool.completed', tool: 'read_file', result: envelope }, 'hermes-tool-1');
  const [text, media] = item.result.content;
  assert.ok(!JSON.stringify(item).includes(png.slice(0, 60)), 'no base64 in the item');
  assert.equal(JSON.parse(text.text)._multimodal, true, 'the envelope is still the envelope');
  assert.equal(media.type, 'image');
  assert.ok(isInlineMediaPath(media.path));
});

test('the image vision_analyze looked at is shown when it is a workspace file', () => {
  const item: any = hermesToolItem({
    event: 'tool.completed', tool: 'vision_analyze', result: 'A cat on a sofa.',
    arguments: JSON.stringify({ image_url: '/root/.hermes/cache/images/cat.png', question: 'what is this?' }),
  }, 'hermes-tool-2');
  const parts = item.result.content.slice(1);
  assert.equal(parts.length, 1);
  assert.match(parts[0].path, /^\/hermes-media\//);
  // Outside the media roots nothing is offered.
  const outside: any = hermesToolItem({ event: 'tool.completed', tool: 'vision_analyze', result: 'x', arguments: { image_url: '/etc/shadow.png' } }, 'hermes-tool-3');
  assert.equal(outside.result.content.length, 1);
});
