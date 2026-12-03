import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBackend } from './backendHealth.js';

test('backend health distinguishes missing, unavailable, and reachable without leaking response bodies', async () => {
  assert.deepEqual(await checkBackend(undefined), { configured: false, reachable: false });
  for (const status of [200, 502]) {
    const result = await checkBackend('https://backend.test/health', async (_url, init) => {
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal);
      return new Response('private diagnostic', { status });
    });
    assert.equal(result.reachable, status === 200);
    assert.equal(result.status, status);
    assert.ok(!JSON.stringify(result).includes('private'));
  }
  const result = await checkBackend('https://backend.test/health', async () => { throw Error('secret'); });
  assert.equal(result.reachable, false);
  assert.ok(!JSON.stringify(result).includes('secret'));
});
