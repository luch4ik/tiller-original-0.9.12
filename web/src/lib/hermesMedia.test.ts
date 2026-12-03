import assert from 'node:assert/strict';
import test from 'node:test';
import { hermesMediaName, hermesMediaRef, hermesMediaUrlRefs, isHermesMediaRef } from './hermesMedia.js';

const ref = (file: string) => '/hermes-media/' + Buffer.from(file).toString('base64url') + file.slice(file.lastIndexOf('.')).toLowerCase();

test('gateway file URLs and workspace media paths map to the same opaque refs the helm serves', () => {
  assert.equal(hermesMediaRef('https://hermes.legacy.example.invalid/files/beard-closeups-seedance25.mp4'), ref('/root/served-files/beard-closeups-seedance25.mp4'));
  assert.equal(hermesMediaRef('/root/.hermes/work/beard-original-retry/shaded-previews/front-shaded.JPG'), ref('/root/.hermes/work/beard-original-retry/shaded-previews/front-shaded.JPG'));
  assert.equal(hermesMediaRef('/root/.hermes/cache/tts/reply.mp3'), ref('/root/.hermes/cache/tts/reply.mp3'));
  assert.ok(isHermesMediaRef(hermesMediaRef('/root/.hermes/cache/images/portrait.png')!));
  for (const bad of ['https://other.test/files/clip.mp4', 'https://hermes.legacy.example.invalid/files/notes.txt', '/root/.hermes/work/delivery.json',
    '/tmp/clip.mp4', '/root/served-files/../secret.mp4', '/root/.hermes/cache/images/clip.mp4', 'https://hermes.legacy.example.invalid/files/clip.mp4?x=1']) {
    assert.equal(hermesMediaRef(bad), null, bad);
  }
});

test('the example.invalid gateway host maps like the lapsed legacy.example.invalid host; look-alikes do not', () => {
  const clipRef = ref('/root/served-files/beard-closeups-seedance25.mp4');
  assert.equal(hermesMediaRef('https://hermes.example.invalid/files/beard-closeups-seedance25.mp4'), clipRef);
  assert.deepEqual(hermesMediaUrlRefs('New host: https://hermes.example.invalid/files/beard-closeups-seedance25.mp4\nOld host: https://hermes.legacy.example.invalid/files/beard-closeups-seedance25.mp4'), [clipRef]);
  for (const bad of ['https://hermes.example.invalid.evil.test/files/clip.mp4', 'https://hermesXexample.invalid/files/clip.mp4', 'https://hermes.example.invalid/files/notes.txt']) assert.equal(hermesMediaRef(bad), null, bad);
});

test('bare gateway links in streamed prose become previews once each; the helm-sealed form needs no mapping', () => {
  const clip = 'https://hermes.legacy.example.invalid/files/beard-closeups-seedance25.mp4';
  assert.deepEqual(hermesMediaUrlRefs('Made the tutorial.\n\n' + clip + '\nAgain: ' + clip + '.'), [ref('/root/served-files/beard-closeups-seedance25.mp4')]);
  assert.deepEqual(hermesMediaUrlRefs('See ' + clip + '?t=3 and https://other.test/files/x.mp4'), []);
  assert.deepEqual(hermesMediaUrlRefs('[Video](' + ref('/root/served-files/clip.mp4') + ')'), []);
  assert.equal(hermesMediaName('/hermes-media/abc.MP4'), 'Generated media.mp4');
});
