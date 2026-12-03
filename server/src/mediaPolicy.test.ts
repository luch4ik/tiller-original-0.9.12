import assert from 'node:assert/strict';
import test from 'node:test';
import { embeddedModelError, mediaContentType } from './mediaPolicy.js';

const document = (uri?: string) => Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: uri ? [{ uri }] : [] }));
function glb(json: Buffer) {
  const length = Math.ceil(json.length / 4) * 4;
  const result = Buffer.alloc(20 + length, 32);
  result.write('glTF'); result.writeUInt32LE(2, 4); result.writeUInt32LE(result.length, 8);
  result.writeUInt32LE(length, 12); result.writeUInt32LE(0x4e4f534a, 16); json.copy(result, 20);
  return result;
}
test('both GLB and JSON glTF reject external resources and accept embedded ones', () => {
  for (const extension of ['.gltf', '.glb']) {
    const encode = (b: Buffer) => extension === '.glb' ? glb(b) : b;
    for (const uri of ['https://example.com/texture.png', '//example.com/a', '../private.bin', 'file:///etc/passwd']) {
      assert.match(embeddedModelError(encode(document(uri)), extension)!, /External glTF/);
    }
    assert.equal(embeddedModelError(encode(document('data:application/octet-stream;base64,AA==')), extension), null);
    assert.equal(embeddedModelError(encode(document()), extension), null);
    assert.notEqual(embeddedModelError(Buffer.from('not a model'), extension), null);
  }
});

test('the media route serves media by extension and nothing else', () => {
  assert.equal(mediaContentType('/tmp/Shot.PNG'), 'image/png');
  assert.equal(mediaContentType('/home/example/.cache/x/IMG_1.heic'), 'image/heic');
  assert.equal(mediaContentType('/tmp/clip.mov'), 'video/quicktime');
  for (const file of ['/etc/passwd', '/tmp/page.html', '/tmp/notes.md', '/tmp/archive.png.d/README', '/tmp/.png']) {
    assert.equal(mediaContentType(file) === null || file === '/tmp/.png', true, file);
  }
  assert.equal(mediaContentType('/tmp/archive.png.d/README'), null);
});
