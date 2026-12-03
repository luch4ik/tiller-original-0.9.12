import test from 'node:test';
import assert from 'node:assert/strict';
import {
  artifactLabel, artifactMediaPath, commandOutputMedia, extractArtifactPathsFromText, extractStructuredArtifactPaths,
  isMediaPath, mediaUrl, normalizeLocalPath,
} from './artifacts';

test('prose names media to preview; documents and archives are paths, not dead cards', () => {
  const text = [
    'Screenshot: /home/example/tmp/shot.png and `/home/example/wane/Saved/clip 1.mp4`.',
    'Report at /home/example/report.pdf, notes /home/example/notes.md, bundle /tmp/out.zip.',
    'See [the frame](file:///home/example/wane/frame%200.png) and ![x](/tmp/pasted.webp).',
    'HEIC from the phone: /home/example/Downloads/IMG_0001.HEIC.',
  ].join('\n');
  assert.deepEqual(extractArtifactPathsFromText(text), [
    '/home/example/wane/frame 0.png', '/tmp/pasted.webp', '/home/example/wane/Saved/clip 1.mp4', '/home/example/tmp/shot.png', '/home/example/Downloads/IMG_0001.HEIC',
  ]);
  assert.equal(isMediaPath('/x/report.pdf'), false);
  // The upload store serves what the owner attached, whatever its type.
  assert.deepEqual(extractArtifactPathsFromText('Attached file: [report.pdf](/home/example/.config/tiller/uploads/ab12.pdf)'), ['/home/example/.config/tiller/uploads/ab12.pdf']);
  assert.equal(isMediaPath('/tiller-inline/' + 'a'.repeat(40) + '/pasted-image-1.png'), true);
});

test('tool results: only media path fields become previews', () => {
  const result = { content: [{ type: 'text', text: 'ok' }, { type: 'image', path: '/tiller-inline/' + 'b'.repeat(40) + '/take_screenshot.png' }], savedPath: '/tmp/report.pdf', outputPath: '/tmp/render.mp4' };
  assert.deepEqual(extractStructuredArtifactPaths(result), ['/tiller-inline/' + 'b'.repeat(40) + '/take_screenshot.png', '/tmp/render.mp4']);
});

test('a command that says it saved media shows it; a listing does not', () => {
  assert.deepEqual(commandOutputMedia('Rendering…\nSaved screenshot to /tmp/inline-lane/shot.png\ndone'), ['/tmp/inline-lane/shot.png']);
  assert.deepEqual(commandOutputMedia("Output #0, mp4, to '/home/example/out/final.mp4':\n  Stream #0:0"), ['/home/example/out/final.mp4']);
  assert.deepEqual(commandOutputMedia('wrote → /tmp/a.webp'), ['/tmp/a.webp']);
  assert.deepEqual(commandOutputMedia('/tmp/a.png\n/tmp/b.png\n/tmp/c.png'), [], 'ls output');
  assert.deepEqual(commandOutputMedia('total 8\n-rw-r--r-- 1 nvx nvx 120 Oct 24 /tmp/a.png'), []);
  assert.equal(commandOutputMedia(Array.from({ length: 10 }, (_, i) => `saved /tmp/f${i}.png`).join('\n')).length, 3, 'capped');
});

test('bridged laptop threads read prose paths from the laptop; structured paths are already routed', () => {
  assert.equal(artifactMediaPath('/tmp/x.png', 'claude-laptop-0a0a'), '/__tiller_laptop__/tmp/x.png');
  assert.equal(artifactMediaPath('/__tiller_laptop__/tmp/x.png', 'claude-laptop-0a0a'), '/__tiller_laptop__/tmp/x.png');
  assert.equal(artifactMediaPath('/hermes-media/abc.png', 'terminal-laptop-1'), '/hermes-media/abc.png');
  assert.equal(artifactMediaPath('/tmp/x.png', 'claude-0a0a'), '/tmp/x.png');
  assert.equal(mediaUrl('/tmp/a b.png', 'terminal-laptop-x'), '/api/fs/media?path=%2F__tiller_laptop__%2Ftmp%2Fa%20b.png');
});

test('labels: inline refs say where they came from, not their hash', () => {
  const ref = '/tiller-inline/' + 'c'.repeat(40) + '/02_shot.png';
  assert.deepEqual(artifactLabel(ref), { head: 'from the conversation', name: '02_shot.png' });
  assert.deepEqual(artifactLabel(ref, '/home/example/wane/Saved/02 shot.png'), { head: '…/wane/Saved/', name: '02 shot.png' });
  assert.equal(artifactLabel('/__tiller_laptop__/home/example/a.png').name, 'a.png');
  assert.equal(normalizeLocalPath('file://evil.example/x.png'), null);
  assert.equal(normalizeLocalPath('//server/share.png'), null);
});
