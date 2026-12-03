/** Live codex terminals: what `view_image` showed and what the human pasted reach the transcript as pictures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RolloutParser, rolloutUserContent } from './terminalSessions.js';
import { InlineMediaStore, inlineMediaStore, isInlineMediaPath } from './inlineMedia.js';

inlineMediaStore(new InlineMediaStore({ dir: null }));

const png = (seed: number) => Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'),
  Buffer.alloc(1300, seed), Buffer.from('0000000049454e44ae426082', 'hex'),
]);
const row = (type: string, payload: unknown, timestamp = new Date().toISOString()) => JSON.stringify({ timestamp, type, payload });

test('an ImageView event becomes an imageView row with a host path', () => {
  const parser = new RolloutParser();
  const lines = [
    row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
    row('response_item', { type: 'function_call', name: 'view_image', call_id: 'call_1', arguments: '{"path":"/home/example/wane/Saved/frame 0.png"}' }),
    row('response_item', { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(5000) }] }),
    row('event_msg', { type: 'item_completed', item: { type: 'ImageView', id: 'exec-1', path: 'file:///home/example/wane/Saved/frame%200.png' } }),
  ];
  const events = parser.append(lines.join('\n') + '\n', 0, 'r');
  const views = events.filter((event) => event.params.item?.type === 'imageView').map((event) => event.params.item);
  assert.equal(views.length, 1);
  assert.equal(views[0].path, '/home/example/wane/Saved/frame 0.png');
  assert.ok(!JSON.stringify(parser.snapshot()).includes('AAAAAAAA'), 'tool output still never inlines base64');
});

test('pasted images: the tag plumbing leaves the text, the picture stays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-rollout-'));
  try {
    const clip = join(dir, 'codex-clipboard-1.png');
    writeFileSync(clip, png(1));
    const content = [
      { type: 'input_text', text: `<image name=[Image #1] path="${clip}">` },
      { type: 'input_image', image_url: 'data:image/png;base64,' + png(1).toString('base64'), detail: 'high' },
      { type: 'input_text', text: '</image>' },
      { type: 'input_text', text: `<image name=[Image #2] path="${join(dir, 'gone.png')}">` },
      { type: 'input_image', image_url: 'data:image/png;base64,' + png(2).toString('base64') },
      { type: 'input_text', text: '</image>' },
      { type: 'input_text', text: '[Image #1] [Image #2] fix and resume' },
    ];
    const parts = rolloutUserContent(content, Date.now());
    assert.deepEqual(parts[0], { type: 'text', text: '[Image #1] [Image #2] fix and resume' });
    assert.deepEqual(parts[1], { type: 'localImage', path: clip }, 'the clipboard file, while it is still there');
    assert.ok(isInlineMediaPath(parts[2].path), 'a vanished clipboard file is shown from the rollout bytes');
    assert.match(parts[2].path, /\/gone\.png$/);

    const parser = new RolloutParser();
    const [event] = parser.append(row('response_item', { type: 'message', role: 'user', content }) + '\n', 0, 'r');
    assert.equal(event.params.item.type, 'userMessage');
    assert.equal(event.params.item.content.length, 3);
    // An image-only message is still a message.
    assert.equal(rolloutUserContent([{ type: 'input_image', image_url: 'data:image/png;base64,' + png(3).toString('base64') }], null).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
