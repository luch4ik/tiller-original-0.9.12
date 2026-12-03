import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hermesImagePath, hermesDisplayText, readHermesMedia, readHermesImage } from './hermesMedia.js';

test('Hermes media tags and old HTTPS image workaround become native artifact references', () => {
  const file = '/root/.hermes/cache/images/example.png';
  const ref = hermesImagePath(file);
  assert.match(ref!, /^\/hermes-media\/[A-Za-z0-9_-]+\.png$/);
  assert.equal(hermesDisplayText('Here\nMEDIA:' + file), `Here\n[Image](${ref})`);
  assert.equal(hermesDisplayText('![Zeus](https://hermes.legacy.example.invalid/files/uploads/beard-zeus.png)'),
    `[Image](${hermesImagePath('/root/served-files/uploads/beard-zeus.png')})`);
  for (const bad of ['/etc/passwd.png', '/root/.hermes/cache/images/../secret.png', 'https://other.test/image.png', '/root/.hermes/cache/images/a.png?x=1']) assert.equal(hermesImagePath(bad), null);
});

test('the example.invalid gateway host and the lapsed legacy.example.invalid host name the same served file', () => {
  const served = hermesImagePath('/root/served-files/uploads/beard-zeus.png');
  assert.equal(hermesImagePath('https://hermes.example.invalid/files/uploads/beard-zeus.png'), served);
  assert.equal(hermesImagePath('https://hermes.legacy.example.invalid/files/uploads/beard-zeus.png'), served);
  assert.equal(hermesDisplayText('![Zeus](https://hermes.example.invalid/files/uploads/beard-zeus.png)'), `[Image](${served})`);
  for (const bad of ['https://hermes.example.invalid.evil.test/files/a.png', 'https://evil.test/hermes.example.invalid/files/a.png', 'https://hermes.example.invalid/files/../etc/a.png']) assert.equal(hermesImagePath(bad), null, bad);
});

test('media reads enforce roots, real paths, extension and size', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tiller-image-test-'));
  try {
    const dir = path.join(root, '.hermes/cache/images');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'image.png');
    await writeFile(file, 'image-bytes');
    assert.equal((await readHermesImage(file, root)).toString(), 'image-bytes');
    const secret = path.join(root, 'secret.png');
    await writeFile(secret, 'private');
    await symlink(secret, path.join(dir, 'escape.png'));
    await assert.rejects(readHermesImage(path.join(dir, 'escape.png'), root), /outside/);
    await writeFile(file, Buffer.alloc(16_000_001));
    await assert.rejects(readHermesImage(file, root), /limit/);
    await assert.rejects(readHermesMedia('/hermes-media/invalid.png'), /Invalid/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('nested generated portraits render while sibling workspaces and directory symlinks remain denied', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tiller-nested-media-'));
  try {
    const home = path.join(root, 'owner');
    const dir = path.join(home, '.hermes/cache/images/watercolor_actual');
    await mkdir(dir, {recursive:true});
    const file = path.join(dir, 'front_watercolor.jpg');
    await writeFile(file, 'portrait');
    assert.equal(hermesDisplayText('Front MEDIA:' + file), 'Front [Image](' + hermesImagePath(file) + ')');
    assert.equal((await readHermesImage(file, home)).toString(), 'portrait');
    const other = path.join(root, 'gf');
    await assert.rejects(readHermesImage(file, other), /outside/);
    const sibling = path.join(home, '.hermes/cache/images-other');
    await mkdir(sibling);await writeFile(path.join(sibling, 'private.jpg'), 'private');
    await symlink(sibling, path.join(dir, 'escape'));
    await assert.rejects(readHermesImage(path.join(dir, 'escape/private.jpg'), home), /outside/);
    assert.equal(hermesImagePath('/root/.hermes/cache/images/watercolor_actual/../../secret.jpg'), null);
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('Hermes videos route to their source host with bounded, root-checked reads', async () => {
  const file = '/root/.hermes/cache/videos/aiproxy_example.mp4';
  const ref = hermesImagePath(file);
  assert.match(ref!, /^\/hermes-media\/[A-Za-z0-9_-]+\.mp4$/);
  assert.equal(hermesImagePath('/root/.hermes/cache/videos/../secret.mp4'), null);
  assert.equal(hermesImagePath('/tmp/clip.mp4'), null);
  assert.equal(hermesImagePath('/root/.hermes/cache/videos/secret.png'), null);
  const root = await mkdtemp(path.join(tmpdir(), 'tiller-video-test-'));
  try {
    const dir = path.join(root, '.hermes/cache/videos');
    await mkdir(dir, {recursive: true});
    const video = path.join(dir, 'clip.mp4');
    await writeFile(video, 'video-bytes');
    await truncate(video, 16_000_001);
    assert.equal((await readHermesImage(video, root)).length, 16_000_001);
    await truncate(video, 64_000_001);
    await assert.rejects(readHermesImage(video, root), /limit/);
    const secret = path.join(root, 'secret.mp4');
    await writeFile(secret, 'private');
    await symlink(secret, path.join(dir, 'escape.mp4'));
    await assert.rejects(readHermesImage(path.join(dir, 'escape.mp4'), root), /outside/);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('editing-job and published videos resolve without exposing other workspace files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tiller-published-video-'));
  try {
    for (const relative of ['.hermes/work/beard-tutorial-v3/raw.mp4', 'served-files/beard-tutorial-v3-seedance25.mp4']) {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), {recursive:true});
      await writeFile(file, 'video');
      assert.ok(hermesImagePath(file));
      assert.equal((await readHermesImage(file, root)).toString(), 'video');
      await assert.rejects(readHermesImage(file, path.join(root, 'gf')), /outside/);
    }
    assert.equal(hermesImagePath(path.join(root, '.hermes/work/private.json')), null);
    // Stills beside a clip are media too; everything else in the job folder stays denied.
    assert.ok(hermesImagePath(path.join(root, '.hermes/work/private.png')));
    assert.equal(hermesImagePath(path.join(root, '.hermes/work/private.env')), null);
    assert.equal(hermesImagePath(path.join(root, 'served-files/../private.mp4')), null);
    const secret = path.join(root, 'secret.mp4');
    await writeFile(secret, 'private');
    const escape = path.join(root, 'served-files/escape.mp4');
    await symlink(secret, escape);
    await assert.rejects(readHermesImage(escape, root), /outside/);
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('remote media is fetched once per ref within the cache window; a probe and its seeks share one transfer', async () => {
  const before = process.env.TILLER_HERMES_MEDIA_SSH;
  process.env.TILLER_HERMES_MEDIA_SSH = 'hermes-host';
  try {
    const clip = '/root/.hermes/cache/videos/clip.mp4', other = '/root/.hermes/cache/videos/other.mp4';
    const fetched: string[] = [];
    let now = 1_000_000;
    const remote = async (file: string, host: string) => { assert.equal(host, 'hermes-host'); fetched.push(file); await new Promise(resolve => setTimeout(resolve, 5)); return Buffer.from('bytes of ' + file); };
    const read = (file: string) => readHermesMedia(hermesImagePath(file)!, remote, () => now);
    const [first, second] = await Promise.all([read(clip), read(clip)]); // concurrent probe + seek
    assert.equal(first.toString(), 'bytes of ' + clip); assert.equal(second, first);
    now += 30_000;
    assert.equal((await read(clip)).toString(), 'bytes of ' + clip);
    assert.deepEqual(fetched, [clip]);
    assert.equal((await read(other)).toString(), 'bytes of ' + other);
    assert.equal(fetched.length, 2);
    now += 60_000; // past the TTL: fetched again, once
    await read(clip); await read(clip);
    assert.deepEqual(fetched, [clip, other, clip]);
    // A failed transfer is not cached.
    await assert.rejects(readHermesMedia(hermesImagePath('/root/.hermes/cache/videos/gone.mp4')!, async () => { throw new Error('ssh failed'); }, () => now), /ssh failed/);
    let recovered = 0;
    await readHermesMedia(hermesImagePath('/root/.hermes/cache/videos/gone.mp4')!, async () => { recovered++; return Buffer.from('ok'); }, () => now);
    assert.equal(recovered, 1);
  } finally { if (before === undefined) delete process.env.TILLER_HERMES_MEDIA_SSH; else process.env.TILLER_HERMES_MEDIA_SSH = before; }
});

test('published clips, job-folder stills and voice-overs become inline links from every spelling the agent uses', () => {
  const clip = 'https://hermes.legacy.example.invalid/files/beard-closeups-seedance25.mp4';
  const ref = hermesImagePath('/root/served-files/beard-closeups-seedance25.mp4')!;
  assert.match(ref, /^\/hermes-media\/[A-Za-z0-9_-]+\.mp4$/);
  assert.equal(hermesImagePath(clip), ref);
  // The shape the gateway actually returned on 2026-09-20: prose, blank line, bare URL.
  assert.equal(hermesDisplayText('Made the tutorial.\n\n' + clip), 'Made the tutorial.\n\n[Video](' + ref + ')');
  assert.equal(hermesDisplayText('Watch <' + clip + '> now.'), 'Watch [Video](' + ref + ') now.');
  assert.equal(hermesDisplayText('Here: ' + clip + '.'), 'Here: [Video](' + ref + ').');
  assert.equal(hermesDisplayText('[the clip](' + clip + ')'), '[the clip](' + ref + ')');
  assert.equal(hermesDisplayText('![preview](' + clip + ')'), '[Video](' + ref + ')');
  assert.equal(hermesDisplayText('MEDIA: ' + clip), '[Video](' + ref + ')');
  const still = '/root/.hermes/work/beard-original-retry/shaded-previews/front-shaded.jpg';
  assert.equal(hermesDisplayText('Shaded.\n\nMEDIA:' + still + '\nMEDIA:' + still.replace('front', 'side')),
    'Shaded.\n\n[Image](' + hermesImagePath(still) + ')\n[Image](' + hermesImagePath(still.replace('front', 'side')) + ')');
  const voice = '/root/.hermes/cache/tts/reply.mp3';
  assert.equal(hermesDisplayText('MEDIA:' + voice), '[Audio](' + hermesImagePath(voice) + ')');
  assert.equal(hermesDisplayText('[Audio](' + hermesImagePath(voice) + ')'), '[Audio](' + hermesImagePath(voice) + ')'); // idempotent
  // Left exactly as written: foreign hosts, documents, paths outside the roots, query strings.
  for (const text of ['https://other.test/files/clip.mp4', 'https://hermes.legacy.example.invalid/files/notes.txt', 'MEDIA:/tmp/clip.mp4',
    'https://hermes.legacy.example.invalid/files/clip.mp4?x=1', 'https://hermes.legacy.example.invalid/files/../etc/clip.mp4', '`/root/.hermes/work/private.env`']) {
    assert.equal(hermesDisplayText(text), text);
  }
  assert.equal(hermesImagePath('https://hermes.legacy.example.invalid/files/'), null);
  assert.equal(hermesImagePath('/root/.hermes/cache/tts/../secret.mp3'), null);
  assert.equal(hermesImagePath('/root/.hermes/cache/images/clip.mp4'), null); // kind and root must agree
});

test('job-folder stills and voice-overs read under the same containment and their own size caps', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tiller-still-audio-'));
  try {
    for (const relative of ['.hermes/work/beard-original-retry/shaded-previews/front-shaded.jpg', 'served-files/contact.png', '.hermes/cache/tts/reply.mp3', 'served-files/voice-over.m4a']) {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'media');
      assert.ok(hermesImagePath(file), relative);
      assert.equal((await readHermesImage(file, root)).toString(), 'media');
      await assert.rejects(readHermesImage(file, path.join(root, 'gf')), /outside/);
    }
    const voice = path.join(root, '.hermes/cache/tts/reply.mp3');
    await truncate(voice, 32_000_000);
    assert.equal((await readHermesImage(voice, root)).length, 32_000_000);
    await truncate(voice, 32_000_001);
    await assert.rejects(readHermesImage(voice, root), /limit/);
    const still = path.join(root, 'served-files/contact.png');
    await truncate(still, 16_000_001);
    await assert.rejects(readHermesImage(still, root), /limit/);
    const secret = path.join(root, 'secret.jpg');
    await writeFile(secret, 'private');
    await symlink(secret, path.join(root, '.hermes/work/escape.jpg'));
    await assert.rejects(readHermesImage(path.join(root, '.hermes/work/escape.jpg'), root), /outside/);
    // Audio refs travel the remote path too; a document dressed as a ref never resolves.
    const before = process.env.TILLER_HERMES_MEDIA_SSH;
    process.env.TILLER_HERMES_MEDIA_SSH = 'hermes-host';
    try {
      const bytes = await readHermesMedia(hermesImagePath('/root/.hermes/cache/tts/reply.mp3')!, async () => Buffer.from('opus'), () => 5);
      assert.equal(bytes.toString(), 'opus');
      await assert.rejects(readHermesMedia('/hermes-media/' + Buffer.from('/root/.hermes/work/private.env').toString('base64url') + '.env'), /Invalid/);
      await assert.rejects(readHermesMedia('/hermes-media/' + Buffer.from('/root/.hermes/work/private.env').toString('base64url') + '.mp3'), /Invalid/);
    } finally { if (before === undefined) delete process.env.TILLER_HERMES_MEDIA_SSH; else process.env.TILLER_HERMES_MEDIA_SSH = before; }
  } finally { await rm(root, { recursive: true, force: true }); }
});
