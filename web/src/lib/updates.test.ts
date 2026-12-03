import assert from 'node:assert/strict';
import test from 'node:test';
import { checkWebUpdate } from './updates';

test('update check compares published builds and bypasses caches', async () => {
  const request: typeof fetch = async (url, init) => {
    assert.match(String(url), /^\/version\.json\?check=\d+$/);
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.credentials, 'same-origin');
    assert.ok(init?.signal);
    return Response.json({ buildId: 'new' });
  };
  assert.equal(await checkWebUpdate('old', request), 'available');
  assert.equal(await checkWebUpdate('new', request), 'current');
});

test('missing metadata, network errors and malformed replies never mean up to date', async () => {
  await assert.rejects(checkWebUpdate(null, async () => { throw new Error('must not fetch'); }), /Build information/);
  for (const response of [Response.json({}), Response.json({ buildId: 1 }), Response.json({ buildId: '' }), new Response('<html>fallback</html>'), new Response('', { status: 503 })]) {
    await assert.rejects(checkWebUpdate('old', async () => response));
  }
  await assert.rejects(checkWebUpdate('old', async () => { throw new DOMException('Timed out', 'TimeoutError'); }));
});
