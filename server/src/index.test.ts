import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';

// Keep module import side-effect-free even on developer machines whose shell
// exports live bridge settings.
const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-index-test-'));
process.env.TILLER_STATE_DIR = stateDir;
process.env.TILLER_PROXY_URL = '';
process.env.TILLER_TUYA_URL = '';
process.env.TILLER_CLAUDE = '0';
process.env.TILLER_LAPTOP_URL = '';
process.env.TILLER_SESSION_NAMING_MODEL = 'deepseek-flash';
process.env.TILLER_TOKEN = 'test-enrollment-secret-not-a-production-credential';
// Pairing has its own secret; the signing key above is never a pairing token.
process.env.TILLER_ENROLLMENT_TOKEN = 'test-pairing-secret-not-a-production-credential';

after(() => {
  const vapidFile = path.join(stateDir, 'push-vapid.json');
  if (existsSync(vapidFile)) execFileSync('shred', ['-u', vapidFile]);
  rmSync(stateDir, { recursive: true, force: true });
});

const {
  app,
  claudeRouteLabel,
  configuredReflectModel,
  hermesRouteLabel,
  isHermesThreadStart,
  proxyModelSnapshotFromResponse,
  requireHermesGateway,
  startHermesBackground,
} = await import('./index.js');
type Snapshot = Awaited<ReturnType<typeof proxyModelSnapshotFromResponse>>;

test('session naming settings require owner authentication and validate the separate model selection', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/claude/session-naming`;
  try {
    assert.equal((await fetch(base)).status, 401);
    assert.equal((await fetch(base, { method: 'POST' })).status, 401);
    const { mintSessionToken } = await import('./auth.js');
    const headers = { Authorization: `Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}`, 'content-type': 'application/json' };
    const initial = await fetch(base, { headers });
    assert.equal(initial.status, 200);
    const settings: any = await initial.json();
    assert.equal(settings.model, 'deepseek-flash');
    assert.equal(settings.configured, false);
    assert.equal(settings.enabled, false);
    const changed = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ enabled: false, model: 'qwen3.8-flash' }) });
    assert.equal(changed.status, 200);
    assert.equal((await changed.json() as any).model, 'qwen3.8-flash');
    for (const body of [{ enabled: true, model: 'qwen3.8-flash' }, { enabled: false, model: 'unknown' }, {}]) {
      assert.equal((await fetch(base, { method: 'POST', headers, body: JSON.stringify(body) })).status, 400);
    }
    assert.equal((await (await fetch(base, { headers })).json() as any).model, 'qwen3.8-flash');
  } finally { server.closeAllConnections(); server.close(); }
});

test('agent spawning answers only an owner session, and only on a helm with the coding agents', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/claude/sessions/spawn`;
  const body = JSON.stringify({ engine: 'claude', cwd: '/tmp' });
  try {
    const { mintSessionToken, mintScopedToken } = await import('./auth.js');
    const post = (authorization?: string) => fetch(url, {
      method: 'POST', body, headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    });
    assert.equal((await post()).status, 401);
    // Scoped lanes (deploy, gates) are not sessions.
    assert.equal((await post(`Bearer ${mintScopedToken(process.env.TILLER_TOKEN!, 'deploy')}`)).status, 401);
    assert.equal((await post(`Bearer ${mintScopedToken(process.env.TILLER_TOKEN!, 'home-gates')}`)).status, 401);
    // This helm runs with TILLER_CLAUDE=0: refused before any tmux is touched.
    const owner = await post(`Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}`);
    assert.equal(owner.status, 403);
  } finally { server.closeAllConnections(); server.close(); }
});

test('HTTP enrollment cookie and native session work; raw URL and bearer do not', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const raw = process.env.TILLER_ENROLLMENT_TOKEN!;
    // The session-signing key is not a pairing token, whatever the old README said.
    const signingKey = await fetch(`${base}/api/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: process.env.TILLER_TOKEN }),
    });
    assert.equal(signingKey.status, 401);
    assert.equal(signingKey.headers.get('set-cookie'), null);
    const exchange = await fetch(`${base}/api/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: raw }),
    });
    assert.equal(exchange.status, 200);
    const cookie = exchange.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Path=\//);
    const { sessionToken } = await exchange.json() as { sessionToken: string };
    assert.notEqual(sessionToken, raw);
    assert.equal(exchange.headers.get('cache-control'), 'no-store');
    const credentials: Record<string, string>[] = [{ Cookie: cookie.split(';')[0] }, { Authorization: `Bearer ${sessionToken}` }];
    for (const headers of credentials) {
      const response = await fetch(`${base}/api/approvals`, { headers });
      assert.equal(response.status, 200);
      // An absent integration is not a verified empty home. Native surfaces
      // need an explicit failure, including their history and event streams.
      for (const endpoint of ['/api/tuya/devices', '/api/tuya/history', '/api/tuya/stats', '/api/tuya/events']) {
        const home = await fetch(base + endpoint, { headers });
        assert.equal(home.status, 503, endpoint);
        assert.equal((await home.json() as { error: string }).error, 'No tuya bridge configured.');
      }
    }
    assert.equal((await fetch(`${base}/api/approvals?token=${raw}`)).status, 401);
    assert.equal((await fetch(`${base}/api/approvals`, { headers: { Authorization: `Bearer ${raw}` } })).status, 401);
    assert.equal((await fetch(`${base}/api/approvals`, { headers: { Cookie: 'tiller_session=%E0%A4%A' } })).status, 401);
    assert.equal((await fetch(`${base}/api/session?token=${raw}`).then(r => r.json()) as any).authenticated, false);
    const replay = await fetch(`${base}/api/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: raw }),
    });
    assert.equal(replay.status, 401);
    assert.equal(replay.headers.get('set-cookie'), null);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('proxy model refresh accepts a fully valid catalogue', async () => {
  const snapshot = await proxyModelSnapshotFromResponse(
    new Response(JSON.stringify({
      data: [
        { id: 'glm-5.3', owned_by: 'zai' },
        { id: 'gpt-5.6-sol' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
    1234,
  );

  assert.deepEqual(snapshot, {
    at: 1234,
    data: [
      { id: 'glm-5.3', owned_by: 'zai' },
      { id: 'gpt-5.6-sol' },
    ],
  });
});

test('proxy model refresh rejects HTTP and schema failures without replacing a good cache', async () => {
  const good: Snapshot = { at: 1000, data: [{ id: 'glm-5.3', owned_by: 'zai' }] };

  for (const response of [
    new Response(JSON.stringify({ data: [] }), { status: 503 }),
    new Response(JSON.stringify({ error: 'upstream failed' }), { status: 200 }),
    new Response(JSON.stringify({ data: [{ id: '' }] }), { status: 200 }),
    new Response(JSON.stringify({ data: [{ id: 'glm-5.3', owned_by: 42 }] }), { status: 200 }),
    new Response('not json', { status: 200 }),
  ]) {
    let cached = good;
    await assert.rejects(async () => {
      // This is the same assign-after-validation pattern used by the refresh:
      // rejection must leave the previous object, including its timestamp.
      cached = await proxyModelSnapshotFromResponse(response, 2000);
    });
    assert.strictEqual(cached, good);
  }
});

test('plain chat remains a Hermes route even when access is unavailable', () => {
  assert.equal(isHermesThreadStart('thread/start', {}), true);
  assert.equal(isHermesThreadStart('thread/start', { engine: 'hermes' }), true);
  assert.equal(isHermesThreadStart('thread/start', { engine: 'claude' }), false);
  assert.equal(isHermesThreadStart('thread/start', { model: 'glm-5.3' }), false);
  assert.throws(() => requireHermesGateway(false), /No hermes gateway key/);
  assert.doesNotThrow(() => requireHermesGateway(true));
});

test('Hermes is presented as an engine route with its concrete model', () => {
  assert.equal(hermesRouteLabel('zhipu/glm-5.3'), 'Hermes · GLM-5.3');
  assert.equal(hermesRouteLabel(null), 'Hermes');
});

test('Claude is presented as an engine route with its concrete configured model', () => {
  assert.equal(claudeRouteLabel('claude-opus-5'), 'Claude · Opus 5');
  assert.equal(claudeRouteLabel('anthropic/claude-sonnet-5'), 'Claude · Sonnet 5');
  // What a session transcript actually names: wrapper-pinned models and Bedrock ids.
  assert.equal(claudeRouteLabel('claude-fable-5-1[1m]'), 'Claude · Fable 5.1');
  assert.equal(claudeRouteLabel('bedrock/us.anthropic.claude-fable-5-1'), 'Claude · Fable 5.1');
  assert.equal(claudeRouteLabel('claude-haiku-4-5-20251001'), 'Claude · Haiku 4.5');
  assert.equal(claudeRouteLabel(null), 'Claude');
});

test('reflection model selection never substitutes a later chain candidate', () => {
  assert.equal(
    configuredReflectModel({
      TILLER_REFLECT_MODEL: 'glm-5.3',
      TILLER_REFLECT_CHAIN: 'opus-5, gpt-oss-120b',
      TILLER_DEFAULT_MODEL: 'fallback-default',
    }),
    'glm-5.3',
  );
  assert.equal(
    configuredReflectModel({ TILLER_REFLECT_CHAIN: ' opus-5 , gpt-oss-120b ' }),
    'opus-5',
  );
  // The chat default is not a reflection fallback. Missing reflection config
  // must surface to the caller rather than silently changing the model.
  assert.equal(configuredReflectModel({ TILLER_DEFAULT_MODEL: 'glm-5.3' }), null);
  assert.equal(configuredReflectModel({}), null);
});

// This route is documented as "media extensions only", but it served ANY absolute
// path whose segments contain no dot: /api/fs/media?path=/etc/passwd returned the
// real file. Dotfiles 404'd only from express's default, not from any policy.
test('the media route serves media files and refuses non-media host paths', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const { mintSessionToken } = await import('./auth.js');
    const headers = { Authorization: `Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}` };
    for (const target of ['/etc/passwd', '/etc/hostname', '/etc/hosts']) {
      const response = await fetch(`${base}/api/fs/media?path=${encodeURIComponent(target)}`, { headers });
      assert.notEqual(response.status, 200, `${target} must not be served`);
      assert.ok(!/root:x:0:0/.test(await response.text()), `${target} contents must not leak`);
    }
    // ...and it is a confinement, not a blanket denial: a real media file serves.
    const media = path.join(stateDir, 'confine-check.png');
    writeFileSync(media, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const served = await fetch(`${base}/api/fs/media?path=${encodeURIComponent(media)}`, { headers });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
  } finally {
    server.close();
  }
});

test('without a pairing secret, enrollment is refused rather than falling back to the signing key', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const pairing = process.env.TILLER_ENROLLMENT_TOKEN;
  const errors = console.error;
  const logged: string[] = [];
  delete process.env.TILLER_ENROLLMENT_TOKEN;
  console.error = (...args: unknown[]) => { logged.push(args.join(' ')); };
  try {
    const response = await fetch(`${base}/api/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: process.env.TILLER_TOKEN }),
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json() as any).code, 'enrollment_unconfigured');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.match(logged.join('\n'), /TILLER_ENROLLMENT_TOKEN is not set/);
  } finally {
    console.error = errors;
    process.env.TILLER_ENROLLMENT_TOKEN = pairing;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a valid session refreshes into a fresh 30-day session; anything else is 401', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const { mintSessionToken, mintScopedToken } = await import('./auth.js');
    const ageing = mintSessionToken(process.env.TILLER_TOKEN!, Date.now() - 29 * 86_400_000);
    const presented: Record<string, string>[] = [{ Authorization: `Bearer ${ageing}` }, { Cookie: `tiller_session=${encodeURIComponent(ageing)}` }];
    for (const headers of presented) {
      const before = Date.now();
      const response = await fetch(`${base}/api/session/refresh`, { method: 'POST', headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = await response.json() as { token: string; expiresAt: number };
      assert.notEqual(body.token, ageing);
      assert.ok(body.expiresAt >= before + 30 * 86_400_000 - 1000 && body.expiresAt <= Date.now() + 30 * 86_400_000);
      const cookie = response.headers.get('set-cookie')!;
      assert.match(cookie, /^tiller_session=/);
      assert.match(cookie, /HttpOnly/);
      assert.equal((await fetch(`${base}/api/approvals`, { headers: { Authorization: `Bearer ${body.token}` } })).status, 200);
    }
    const expired = mintSessionToken(process.env.TILLER_TOKEN!, Date.now() - 31 * 86_400_000);
    const refused: Record<string, string>[] = [{}, { Authorization: `Bearer ${expired}` }, { Authorization: `Bearer ${mintScopedToken(process.env.TILLER_TOKEN!, 'deploy')}` },
      { Authorization: `Bearer ${process.env.TILLER_ENROLLMENT_TOKEN}` }, { Authorization: `Bearer ${mintSessionToken('another-helm')}` }];
    for (const headers of refused) {
      const response = await fetch(`${base}/api/session/refresh`, { method: 'POST', headers });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: 'Unauthorized', code: 'unauthorized', retryable: false });
      assert.equal(response.headers.get('set-cookie'), null);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('API errors carry a real status and code; unknown API paths are JSON 404s, not the web app', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const { mintSessionToken } = await import('./auth.js');
    const headers = { Authorization: `Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}`, 'content-type': 'application/json' };
    const rpc = async (method: unknown, params?: unknown) => {
      const response = await fetch(`${base}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, params }) });
      return { status: response.status, body: await response.json() as any };
    };
    assert.deepEqual(await rpc(''), { status: 400, body: { error: 'Expected { method, params? }', code: 'invalid', retryable: false } });
    // The claude engine is off in this process: a policy refusal, not an upstream failure.
    const disabled = await rpc('thread/start', { engine: 'claude' });
    assert.equal(disabled.status, 403);
    assert.equal(disabled.body.code, 'engine_disabled');
    assert.equal(disabled.body.retryable, false);
    // A live terminal that does not exist is an unknown thread.
    const gone = await rpc('thread/resume', { threadId: 'terminal-WyJhZ2VudC1jb2RleC10ZXN0Il0' });
    assert.equal(gone.status, 404);
    assert.equal(gone.body.code, 'not_found');
    const unsupported = await rpc('turn/queue', { threadId: 'terminal-WyJhZ2VudC1jb2RleC10ZXN0Il0' });
    assert.equal(unsupported.status, 400);

    for (const missing of ['/api/health', '/api/nope/deeper', '/api/']) {
      const response = await fetch(base + missing, { headers });
      assert.equal(response.status, 404, missing);
      assert.deepEqual(await response.json(), { error: 'No such API endpoint.', code: 'not_found', retryable: false });
    }
    // Routing is case-sensitive: an upper-case spelling is not the owner route.
    const upper = await fetch(`${base}/API/approvals`, { headers });
    assert.notEqual(upper.status, 200);
    assert.ok(!(await upper.text()).includes('"approvals"'));

    // A malformed body is the caller's 400, in the same JSON dialect.
    const malformed = await fetch(`${base}/api/rpc`, { method: 'POST', headers, body: '{"method":' });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json() as any).retryable, false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('liveness and readiness answer without a credential', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const live = await fetch(`${base}/healthz`);
    assert.equal(live.status, 200);
    const body = await live.json() as any;
    assert.equal(body.ok, true);
    assert.match(body.version, /^\d+\.\d+\.\d+/);
    assert.match(body.bootId, /^[0-9a-f-]{36}$/);
    assert.equal(typeof body.uptimeS, 'number');
    assert.equal((await (await fetch(`${base}/healthz`)).json() as any).bootId, body.bootId);
    // Readiness follows the gateway; a developer machine may have one configured.
    const gateway = http.createServer((req, res) => { res.statusCode = req.url === '/health' ? 200 : 404; res.end('{}'); });
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const previous = process.env.TILLER_HERMES_URL;
    try {
      process.env.TILLER_HERMES_URL = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
      const healthy = await fetch(`${base}/readyz`);
      const healthyBody = await healthy.json() as any;
      assert.equal(healthy.status, 200);
      assert.equal(healthyBody.ok, true);
      assert.equal(healthyBody.bootId, body.bootId);
      gateway.close();
      process.env.TILLER_HERMES_URL = 'http://127.0.0.1:9';
      const down = await fetch(`${base}/readyz`);
      const downBody = await down.json() as any;
      assert.equal(down.status, downBody.hermes.configured ? 503 : 200);
      assert.equal(downBody.ok, !downBody.hermes.configured);
    } finally {
      if (previous === undefined) delete process.env.TILLER_HERMES_URL; else process.env.TILLER_HERMES_URL = previous;
      gateway.close();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('only a presented session may send a large body', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const { mintSessionToken } = await import('./auth.js');
    const large = JSON.stringify({ token: 'x'.repeat(200_000) });
    const anonymous = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: large });
    assert.equal(anonymous.status, 413);
    assert.equal((await anonymous.json() as any).code, 'too_large');
    const authorized = await fetch(`${base}/api/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'thread/start', params: { engine: 'claude', padding: 'x'.repeat(200_000) } }),
    });
    assert.equal(authorized.status, 403, 'parsed and routed, not refused for size');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('the Hermes delivery feed is consumed unless this helm leaves it to the other one', async () => {
  const quiet = console.log;
  const env = process.env.TILLER_HERMES_DELIVERIES;
  delete process.env.TILLER_HERMES_DELIVERIES;
  console.log = () => {};
  try {
    for (const [deliveries, polled] of [[undefined, true], ['1', true], ['0', false]] as const) {
      let polls = 0;
      const background = startHermesBackground({ resumeActiveRuns: () => 0, pollDeliveries: async () => { polls += 1; } }, { enabled: true, deliveries, intervalMs: 5 });
      await new Promise(resolve => setTimeout(resolve, 60));
      background.stop();
      assert.equal(background.polling, polled, String(deliveries));
      assert.equal(polls > 0, polled, `TILLER_HERMES_DELIVERIES=${deliveries}`);
    }
    // No gateway key, no feed.
    const off = startHermesBackground({ resumeActiveRuns: () => 0, pollDeliveries: async () => assert.fail('polled without a gateway') }, { enabled: false, intervalMs: 5 });
    await new Promise(resolve => setTimeout(resolve, 30));
    off.stop();
    assert.equal(off.polling, false);
  } finally {
    console.log = quiet;
    if (env !== undefined) process.env.TILLER_HERMES_DELIVERIES = env;
  }
});

test('boot follows again the Hermes runs the last helm process left, whether or not it takes the feed', () => {
  const quiet = console.log;
  console.log = () => {};
  try {
    for (const deliveries of [undefined, '0']) {
      let resumed = 0;
      const background = startHermesBackground({ resumeActiveRuns: () => { resumed += 1; return 1; }, pollDeliveries: async () => {} }, { enabled: true, deliveries, intervalMs: 60_000 });
      background.stop();
      assert.equal(resumed, 1, `TILLER_HERMES_DELIVERIES=${deliveries}`);
    }
    startHermesBackground({ resumeActiveRuns: () => assert.fail('resumed without a gateway'), pollDeliveries: async () => {} }, { enabled: false }).stop();
  } finally {
    console.log = quiet;
  }
});
