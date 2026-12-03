import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  externalizeDataUrls, externalizeInlineMedia, InlineMediaStore, inlineMediaName, isInlineMediaPath,
  base64ImageSize, imageSize, localPathFromUri, sniffImage, unchangedImageFile,
} from './inlineMedia.js';

/** A real (tiny) PNG, padded so the base64 clears the externalize threshold. */
function png(seed = 0): Buffer {
  const head = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  const body = Buffer.alloc(1200, seed);
  return Buffer.concat([head, body, Buffer.from('0000000049454e44ae426082', 'hex')]);
}
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1500, 7), Buffer.from([0xff, 0xd9])]);

function store(dir: string | null = null) {
  return new InlineMediaStore({ dir });
}

test('only real raster images are accepted, whatever the claimed type says', () => {
  const s = store();
  assert.equal(sniffImage(png()), 'png');
  assert.equal(sniffImage(jpeg()), 'jpg');
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), null);
  assert.equal(sniffImage(Buffer.from('<!doctype html><html><body>hi</body></html>')), null);
  assert.equal(s.remember(Buffer.from('<html><script>alert(1)</script></html>'.repeat(50)).toString('base64'), 'image/png'), null);
  // A JPEG labelled PNG is stored and served as the JPEG it is.
  const ref = s.remember(jpeg().toString('base64'), 'image/png', 'shot.png')!;
  assert.match(ref, /^\/tiller-inline\/[a-f0-9]{40}\/shot\.jpg$/);
  assert.equal(s.read(ref)!.type, 'image/jpeg');
});

test('refs are content addressed, carry a safe display name, and read back the same bytes', () => {
  const s = store();
  const bytes = png(1);
  const a = s.remember(bytes.toString('base64'), 'image/png', '/home/example/wane/Saved/Proof/02 shot (final).PNG')!;
  const b = s.remember(bytes.toString('base64'), 'image/png', 'other.png')!;
  assert.ok(isInlineMediaPath(a));
  assert.equal(a.split('/')[2], b.split('/')[2], 'same bytes, same key');
  assert.equal(path.basename(a), '02_shot_final_.png');
  assert.deepEqual(s.read(a)!.bytes, bytes);
  assert.equal(inlineMediaName('../../etc/passwd', 'png'), 'passwd.png');
  assert.equal(inlineMediaName('скриншот.jpg', 'jpg'), 'image.jpg');
  assert.equal(inlineMediaName(null, 'webp'), 'image.webp');
  for (const bad of ['/tiller-inline/../../etc/passwd', '/tiller-inline/abc/x.png', '/tiller-inline/' + 'a'.repeat(40) + '/../x.png', '/tmp/x.png']) {
    assert.equal(s.read(bad), null, bad);
  }
});

test('the write-behind copy survives a restart and is evicted oldest-first past its cap', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-inline-'));
  try {
    const first = new InlineMediaStore({ dir, diskBytes: 4000 });
    const refs = [1, 2, 3, 4].map((seed) => first.remember(png(seed).toString('base64'), 'image/png', `f${seed}`)!);
    await new Promise((resolve) => setTimeout(resolve, 100)); // let the async writes land
    const restarted = new InlineMediaStore({ dir });
    const survivors = refs.filter((ref) => restarted.read(ref));
    assert.ok(survivors.length >= 1 && survivors.length < 4, `kept ${survivors.length} of 4 under a 4 KB cap`);
    assert.ok(survivors.includes(refs[3]), 'the newest survives');
    assert.ok(readdirSync(dir).every((name) => /^[a-f0-9]{40}\.png$/.test(name)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('memory stays within its byte budget', () => {
  const s = new InlineMediaStore({ dir: null, memoryBytes: 3000 });
  const refs = [1, 2, 3].map((seed) => s.remember(png(seed).toString('base64'), 'image/png')!);
  assert.equal(s.read(refs[0]), null, 'oldest evicted from a memory-only store');
  assert.ok(s.read(refs[2]));
});

test('engine payloads: every inline image shape becomes a media path; nothing else changes', () => {
  const s = store();
  const b64 = png(3).toString('base64');
  const untouched = { type: 'agentMessage', id: 'a', text: 'hello' };
  const payload = {
    threadId: 't',
    item: {
      type: 'mcpToolCall', id: 'm',
      result: { content: [{ type: 'text', text: 'shot' }, { type: 'image', data: b64, mimeType: 'image/png' }] },
    },
    other: untouched,
  };
  const out = externalizeInlineMedia(payload, s);
  assert.notEqual(out, payload, 'copy on write');
  assert.equal(out.other, untouched, 'unchanged branches are the same objects');
  const block = (out.item.result.content as any[])[1];
  assert.equal(block.data, undefined);
  assert.ok(isInlineMediaPath(block.path));
  assert.equal((payload.item.result.content as any[])[1].data, b64, 'the input is not mutated');

  const anthropic = externalizeInlineMedia({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } }, s) as any;
  assert.equal(anthropic.source, undefined);
  assert.ok(isInlineMediaPath(anthropic.path));

  const user = externalizeInlineMedia({ type: 'userMessage', content: [{ type: 'text', text: 'look' }, { type: 'image', url: `data:image/png;base64,${b64}` }] }, s) as any;
  assert.equal(user.content[1].type, 'localImage');
  assert.ok(isInlineMediaPath(user.content[1].path));

  const rollout = externalizeInlineMedia({ type: 'input_image', image_url: `data:image/png;base64,${b64}` }, s) as any;
  assert.deepEqual(Object.keys(rollout).sort(), ['path', 'type']);

  const openai = externalizeInlineMedia({ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } }, s) as any;
  assert.ok(isInlineMediaPath(openai.image_url.url));

  const generated = externalizeInlineMedia({ type: 'imageGeneration', id: 'g', status: 'completed', result: b64 }, s) as any;
  assert.equal(generated.result, '');
  assert.ok(isInlineMediaPath(generated.savedPath));
  const saved = externalizeInlineMedia({ type: 'imageGeneration', id: 'g', result: b64, savedPath: '/home/example/.codex/generated/x.png' }, s) as any;
  assert.equal(saved.savedPath, '/home/example/.codex/generated/x.png');

  const hermes = JSON.stringify({ _multimodal: true, content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } }] });
  const text = externalizeInlineMedia({ type: 'text', text: hermes }, s) as any;
  assert.ok(!text.text.includes('base64,iVBOR'));
  assert.ok(isInlineMediaPath(JSON.parse(text.text).content[0].image_url.url), 'JSON text stays valid JSON');

  const view = externalizeInlineMedia({ type: 'imageView', id: 'v', path: 'file:///home/example/wane/frame%200.png' }, s) as any;
  assert.equal(view.path, '/home/example/wane/frame 0.png');

  const small = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  assert.equal(externalizeInlineMedia(small, s), small, 'tiny inline images are left alone');
});

test('a data URL cut off mid-base64 is dropped, not decoded into a broken image', () => {
  const s = store();
  const b64 = png(4).toString('base64');
  const cut = `{"url":"data:image/png;base64,${b64.slice(0, 1200)}…\n[Gateway truncated this result]`;
  const { text, paths } = externalizeDataUrls(cut, s);
  assert.deepEqual(paths, []);
  assert.ok(text.includes('data:image/png;base64,[omitted]…'));
  assert.ok(!text.includes(b64.slice(0, 200)));
  const whole = externalizeDataUrls(`data:image/png;base64,${b64}`, s);
  assert.equal(whole.paths.length, 1, 'a whole-string data URL is complete');
  const prose = externalizeDataUrls(`see ![x](data:image/png;base64,${b64}) above`, s);
  assert.equal(prose.text, `see ![x](${prose.paths[0]}) above`);
});

test('unchangedImageFile: present, an image, and not rewritten since it was read', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-read-'));
  try {
    const file = path.join(dir, 'latest shot.png');
    writeFileSync(file, png());
    const readAt = Date.now();
    assert.equal(unchangedImageFile(file, readAt), true);
    assert.equal(unchangedImageFile(file, null), true, 'unknown read time trusts the file');
    const later = new Date(readAt + 60_000);
    utimesSync(file, later, later);
    assert.equal(unchangedImageFile(file, readAt), false, 'rewritten after the read');
    assert.equal(unchangedImageFile(path.join(dir, 'gone.png'), readAt), false);
    assert.equal(unchangedImageFile('relative/shot.png', readAt), false);
    writeFileSync(path.join(dir, 'notes.txt'), 'x');
    assert.equal(unchangedImageFile(path.join(dir, 'notes.txt'), null), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('file:// URLs become host paths; other strings pass through', () => {
  assert.equal(localPathFromUri('file:///home/example/wane/Saved/frame%200.png'), '/home/example/wane/Saved/frame 0.png');
  assert.equal(localPathFromUri('file://localhost/tmp/a.png'), '/tmp/a.png');
  assert.equal(localPathFromUri('file://evil.example/tmp/a.png'), 'file://evil.example/tmp/a.png');
  assert.equal(localPathFromUri('/tmp/a.png'), '/tmp/a.png');
});

test('image sizes come from the header, for the box a client reserves', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000007d00000042f08060000001f15c489', 'hex');
  assert.deepEqual(imageSize(png), { width: 2000, height: 1071 });
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0x40, 0x01, 0xf0, 0x00]), Buffer.alloc(8)]);
  assert.deepEqual(imageSize(gif), { width: 320, height: 240 });
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x65, 0x07, 0xd0, 0x03]), Buffer.alloc(12),
  ]);
  assert.deepEqual(imageSize(jpeg), { width: 2000, height: 1125 });
  assert.deepEqual(base64ImageSize(png.toString('base64')), { width: 2000, height: 1071 });
  assert.equal(imageSize(Buffer.from('not an image at all')), null);
});
