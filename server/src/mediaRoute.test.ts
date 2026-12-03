/**
 * `/api/fs/media` failure modes that made inline media "sometimes": inline
 * (base64-only) images, `file://` names, dot-directories, odd file names,
 * HEIC, Range for video, cache headers — and the media-only confinement.
 */
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';

const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-media-route-'));
process.env.TILLER_STATE_DIR = stateDir;
process.env.TILLER_PROXY_URL = '';
process.env.TILLER_TUYA_URL = '';
process.env.TILLER_CLAUDE = '0';
process.env.TILLER_LAPTOP_URL = '';
process.env.TILLER_TOKEN = 'test-media-secret-not-a-production-credential';
process.env.TILLER_ENROLLMENT_TOKEN = 'test-media-pairing-not-a-production-credential';

after(() => {
  const vapidFile = path.join(stateDir, 'push-vapid.json');
  if (existsSync(vapidFile)) execFileSync('shred', ['-u', vapidFile]);
  rmSync(stateDir, { recursive: true, force: true });
});

const { app } = await import('./index.js');
const { mintSessionToken } = await import('./auth.js');
const { rememberInlineImage } = await import('./inlineMedia.js');

const pngBytes = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'),
  Buffer.alloc(1300, 9), Buffer.from('0000000049454e44ae426082', 'hex'),
]);

async function withServer(run: (get: (target: string, init?: RequestInit) => Promise<Response>) => Promise<void>) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { Authorization: `Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}` };
  try {
    await run((target, init = {}) => fetch(`${base}/api/fs/media?path=${encodeURIComponent(target)}`, { ...init, headers: { ...headers, ...(init.headers as any) } }));
  } finally {
    server.close();
  }
}

test('an inline image ref serves its bytes, immutable, with Range; an unknown ref is an honest 404', async () => {
  const ref = rememberInlineImage(pngBytes.toString('base64'), 'image/png', 'pasted.png')!;
  await withServer(async (get) => {
    const whole = await get(ref);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-type'), 'image/png');
    assert.match(whole.headers.get('cache-control') ?? '', /immutable/);
    assert.equal(whole.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), pngBytes);
    const part = await get(ref, { headers: { range: 'bytes=0-7' } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 8);
    const missing = await get('/tiller-inline/' + 'f'.repeat(40) + '/gone.png');
    assert.equal(missing.status, 404);
    assert.match((await missing.json() as any).error, /no longer cached/);
    const traversal = await get('/tiller-inline/../../etc/passwd');
    assert.equal(traversal.status, 404, 'a malformed ref names nothing');
    assert.ok(!/root:x:0:0/.test(await traversal.text()));
  });
});

test('host media: file:// names, dot-directories, spaces/unicode/#/% names, HEIC; still media-only', async () => {
  const dir = path.join(stateDir, 'host files');
  mkdirSync(path.join(dir, '.scratch', 'ünï cødé'), { recursive: true });
  const odd = path.join(dir, '.scratch', 'ünï cødé', 'shot #1 50%.png');
  writeFileSync(odd, pngBytes);
  const heic = path.join(dir, 'photo.HEIC');
  writeFileSync(heic, Buffer.from('000000186674797068656963000000006d69663168656963', 'hex'));
  const secret = path.join(dir, '.scratch', 'notes.txt');
  writeFileSync(secret, 'not media');
  await withServer(async (get) => {
    const served = await get(odd);
    assert.equal(served.status, 200, 'a dot-directory and an odd name are still media');
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('cache-control'), 'private, no-cache', 'a rewritten capture revalidates');
    assert.equal((await get(pathToFileURL(odd).href)).status, 200, 'file:// URL');
    const photo = await get(heic);
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get('content-type'), 'image/heic');
    assert.equal((await get(secret)).status, 415, 'non-media stays refused, dot-directory or not');
    assert.equal((await get('relative/shot.png')).status, 400);
    assert.equal((await get(path.join(dir, 'missing.png'))).status, 404);
  });
});

test('the media route requires a session', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    assert.equal((await fetch(`${base}/api/fs/media?path=${encodeURIComponent('/tmp/x.png')}`)).status, 401);
  } finally {
    server.close();
  }
});
