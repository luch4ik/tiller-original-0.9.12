import test from 'node:test';
import assert from 'node:assert/strict';
import { isResizablePhoto, jpegName, photoTargetSize, preparePhoto } from './photoUpload';

test('photos are sent at most 2048 px on the long edge, aspect kept', () => {
  assert.deepEqual(photoTargetSize(4032, 3024), { width: 2048, height: 1536 });
  assert.deepEqual(photoTargetSize(3024, 4032), { width: 1536, height: 2048 });
  assert.deepEqual(photoTargetSize(1600, 1200), { width: 1600, height: 1200 });
  assert.deepEqual(photoTargetSize(20000, 10), { width: 2048, height: 1 });
});

test('camera photos are re-encoded; screenshots, transparency and animation are not', () => {
  assert.equal(isResizablePhoto('IMG_0042.JPG'), true);
  assert.equal(isResizablePhoto('IMG_0042.heic'), true);
  assert.equal(isResizablePhoto('blob', 'image/jpeg'), true);
  assert.equal(isResizablePhoto('screen.png', 'image/png'), false);
  assert.equal(isResizablePhoto('loop.gif'), false);
  assert.equal(jpegName('IMG_0042.HEIC'), 'IMG_0042.jpg');
  assert.equal(jpegName('.jpg'), 'photo.jpg');
});

test('a file this runtime cannot decode goes up untouched', async () => {
  const file = new File([new Uint8Array([1, 2, 3])], 'IMG_1.jpg', { type: 'image/jpeg' });
  assert.equal(await preparePhoto(file), file);
  const document = new File([new Uint8Array([1])], 'notes.pdf', { type: 'application/pdf' });
  assert.equal(await preparePhoto(document), document);
});
