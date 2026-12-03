#!/usr/bin/env node
/**
 * Tiller test matrix: every automatable row, every helm.
 *
 * Targets come from docs/ops/workspaces.json: each workspace with a `domain` is
 * tested at https://<domain>, through Caddy, the way its people reach it. The
 * laptop helm (127.0.0.1:4173) joins when it is running; it is optional since
 * the 2026-09-24 move of tiller.legacy.example.invalid to the VPS.
 *
 * Sessions are minted the way server/src/auth.ts mints them
 * (`ts1.<expiry>.<issued, base36>~<nonce>.<hmac>`), and nothing is printed:
 *   laptop       from ~/.config/tiller/env (TILLER_ENV_FILE overrides)
 *   VPS helms    on the VPS, over ssh to the registry host, from each workspace's own
 *                env file. Only the short-lived session comes back; the signing
 *                secret never leaves the host. (~/.config/tiller/vps-token was a stale
 *                copy, which is why every VPS row used to answer 401.)
 *
 * Usage:
 *   node scripts/test-matrix.mjs                        full matrix, every helm
 *   node scripts/test-matrix.mjs owner                  one helm (workspace id, or "laptop")
 *   node scripts/test-matrix.mjs --smoke [--build ID]   post-deploy smoke test
 *
 * --smoke is read-only: no engine turns, no device commands, no fuzzing. It checks
 * authentication, that every helm serves the same release (--build pins the
 * expected build id), capabilities and isolation (each workspace refuses every
 * other workspace's session), the model and voice catalogues, and SSE readiness.
 * The full matrix also runs the ACT rows (one lamp toggle pair over the LAN on
 * the laptop helm, tiny engine turns on free routes, smoke threads archived);
 * TILLER_MATRIX_SKIP_ACT=1 skips them. Human-only rows live in docs/TEST-MATRIX.md.
 * Exit code 0 when no row failed, 1 otherwise.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';

const argv = process.argv.slice(2);
const SMOKE = argv.includes('--smoke');
const buildFlag = argv.indexOf('--build');
const EXPECTED_BUILD = buildFlag >= 0 ? argv[buildFlag + 1] : null;
const positional = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--build');
const only = positional[0] === 'vps' ? 'owner' : positional[0]; // "vps" was the owner helm's old name
/** The ACT rows toggle a real lamp and spend engine turns. */
const SKIP_ACT = process.env.TILLER_MATRIX_SKIP_ACT === '1';
const registry = JSON.parse(readFileSync(new URL('../docs/ops/workspaces.json', import.meta.url), 'utf8'));
const sshOptions = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8'];

const base36 = (n) => n.toString(36);
/** server/src/auth.ts mintSessionToken: the issue time rides in the nonce. */
export function mintSession(secret, ttlMs, now = Date.now()) {
  const unsigned = `ts1.${now + ttlMs}.${base36(now)}~${randomBytes(18).toString('base64url')}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}

/** Python run ON the VPS: parse the env file like activate-shared.py and print a
 * session token only. */
const REMOTE_MINT = String.raw`
import base64, hashlib, hmac, secrets, shlex, sys, time
from pathlib import Path
secret = None
for line in Path(sys.argv[1]).read_text().splitlines():
    if line.startswith('TILLER_TOKEN='):
        raw = line.split('=', 1)[1]
        secret = shlex.split(raw)[0] if raw else ''
if not secret: sys.exit('no signing secret in ' + sys.argv[1])
now = int(time.time() * 1000)
digits, n, issued = '0123456789abcdefghijklmnopqrstuvwxyz', now, ''
while True:
    n, r = divmod(n, 36); issued = digits[r] + issued
    if not n: break
payload = 'ts1.%d.%s~%s' % (now + int(sys.argv[2]), issued, secrets.token_urlsafe(18))
print(payload + '.' + base64.urlsafe_b64encode(hmac.new(secret.encode(), payload.encode(), hashlib.sha256).digest()).decode().rstrip('='))
`;

function mintOnHost(envFile, ttlMs) {
  if (!/^\/[\w./-]+$/.test(envFile)) throw new Error('unexpected env path');
  const token = execFileSync('ssh', [...sshOptions, registry.host, `python3 - '${envFile}' ${Number(ttlMs)}`],
    { input: REMOTE_MINT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000 }).trim();
  if (!/^ts1\.\d+\.[0-9a-z]+~[\w-]+\.[\w-]+$/.test(token)) throw new Error('remote mint returned no session');
  return token;
}

function laptopSecret() {
  const raw = readFileSync(process.env.TILLER_ENV_FILE || `${process.env.HOME}/.config/tiller/env`, 'utf8');
  const secret = raw.match(/^TILLER_TOKEN=(.*)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  if (!secret) throw new Error('no TILLER_TOKEN in the laptop env file');
  return secret;
}

const TTL = SMOKE ? 15 * 60_000 : 60 * 60_000;
const HELMS = {};
const rows = [];

function row(helm, name, ok, note = '') {
  rows.push({ helm, name, ok, note: String(note).slice(0, 90) });
  const mark = ok === true ? 'PASS' : ok === false ? 'FAIL' : 'SKIP';
  console.log(`${mark}  [${helm}] ${name}${note ? ` — ${note}` : ''}`);
}

async function api(helm, path, { method = 'GET', body, timeout = 30_000, token = true, bearer, raw = false } = {}) {
  const cfg = HELMS[helm];
  const res = await fetch(cfg.base + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${bearer ?? cfg.token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (raw) return res;
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const rpc = (helm, method, params, timeout = 60_000) =>
  api(helm, '/api/rpc', { method: 'POST', body: { method, params }, timeout });

/** Await one turn's completion + reply via SSE. */
async function watchTurn(helm, threadId, timeoutMs = 150_000) {
  const cfg = HELMS[helm];
  const res = await fetch(`${cfg.base}/api/events`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let reply = '';
  const deadline = Date.now() + timeoutMs - 5000;
  for (;;) {
    if (Date.now() > deadline) return { status: 'timeout', reply };
    const { done, value } = await reader.read();
    if (done) return { status: 'closed', reply };
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = frame.split('\n').find((l) => l.startsWith('data:'));
      if (!data) continue;
      let ev;
      try { ev = JSON.parse(data.slice(5)); } catch { continue; }
      const { method, params } = ev;
      if (params?.threadId !== threadId) continue;
      if (method === 'item/agentMessage/delta') reply += params.delta ?? '';
      if (method === 'item/completed' && params.item?.type === 'agentMessage') reply = params.item.text ?? reply;
      if (method === 'turn/completed') {
        return { status: params.turn?.status, reply, model: params.turn?.model, provider: params.turn?.provider };
      }
    }
  }
}

/** Read-only rows every helm must pass after a deploy. Returns the build it serves. */
async function smokeHelm(helm) {
  const cfg = HELMS[helm];
  let build = null;
  try {
    const bad = await api(helm, '/api/models', { token: false, raw: true });
    row(helm, 'auth: no token → 401', bad.status === 401, `got ${bad.status}`);
    const session = await api(helm, '/api/session');
    row(helm, 'auth: minted session accepted', session.status === 200 && session.json?.authenticated === true, `got ${session.status}`);
  } catch (e) { row(helm, 'auth', false, e.message); }
  try {
    const version = await api(helm, '/version.json', { token: false });
    build = typeof version.json?.buildId === 'string' ? version.json.buildId : null;
    const provenance = version.json?.gitSha ? ` ${String(version.json.gitSha).slice(0, 12)}${version.json.dirty ? '+dirty' : ''}` : '';
    row(helm, 'release: /version.json served', Boolean(build), `${build}${provenance}`);
    if (EXPECTED_BUILD) row(helm, 'release: expected build', build === EXPECTED_BUILD, `want ${EXPECTED_BUILD}`);
  } catch (e) { row(helm, 'release: /version.json', false, e.message); }
  try {
    const caps = await api(helm, '/api/capabilities');
    if (caps.status === 404) row(helm, 'capabilities', null, 'route absent on this release');
    else row(helm, `capabilities: owner=${!cfg.private} coding=${!cfg.private}`,
      caps.status === 200 && caps.json?.owner === !cfg.private && caps.json?.coding === !cfg.private,
      `owner=${caps.json?.owner} coding=${caps.json?.coding}`);
  } catch (e) { row(helm, 'capabilities', false, e.message); }
  try {
    const models = await api(helm, '/api/models', { timeout: 45_000 });
    row(helm, 'models: catalogue served', models.status === 200 && Array.isArray(models.json?.models), `${models.json?.models?.length} models`);
    const voice = await api(helm, '/api/realtime/models');
    row(helm, 'voice: status served', voice.status === 200 && Array.isArray(voice.json?.models), `got ${voice.status}`);
  } catch (e) { row(helm, 'catalogues', false, e.message); }
  if (cfg.private) {
    try {
      for (const route of ['/api/fs/list', '/api/studio/state']) {
        const res = await api(helm, route);
        row(helm, `isolation: owner route ${route} → 403`, res.status === 403, `got ${res.status}`);
      }
    } catch (e) { row(helm, 'isolation: owner routes', false, e.message); }
  }
  for (const other of Object.keys(HELMS)) {
    if (other === helm || !HELMS[other].token || HELMS[other].sharedSecretWith === helm || HELMS[helm].sharedSecretWith === other) continue;
    try {
      const res = await api(helm, '/api/models', { bearer: HELMS[other].token, raw: true });
      row(helm, `isolation: ${other} session refused`, res.status === 401, `got ${res.status}`);
    } catch (e) { row(helm, `isolation: ${other} session refused`, false, e.message); }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const stream = await fetch(cfg.base + '/api/events', { headers: { authorization: `Bearer ${cfg.token}` }, signal: controller.signal });
    const first = await stream.body.getReader().read();
    row(helm, 'sse: /api/events ready', stream.ok && new TextDecoder().decode(first.value ?? new Uint8Array()).includes('ready'), `got ${stream.status}`);
  } catch (e) { row(helm, 'sse: /api/events ready', false, e.message); }
  finally { clearTimeout(timer); controller.abort(); }
  return build;
}

/** Owner-feature rows (studio, home, engines, robustness, misc). */
async function fullHelm(helm) {
  const cfg = HELMS[helm];

  try {
    const ok = await api(helm, '/api/models', { timeout: 45_000 });
    const models = ok.json?.models ?? [];
    row(helm, 'models: farmproxy catalogue big', models.length > 500, `${models.length} models`);
    row(helm, 'models: hermes engine listed', models.some((m) => m.provider === 'hermes'));
    // The coding-agent engines are hidden (TILLER_AGENT_ROUTES=0): no claude
    // route and no codex native route may be offered to a picker.
    const agentRows = models.filter((m) => m.provider === 'claude' || m.provider === null);
    row(helm, 'models: coding agents hidden', agentRows.length === 0, agentRows.map((m) => m.id).join(',') || 'none offered');
    row(helm, 'models: suggested = hermes-agent', ok.json?.suggested?.id === 'hermes-agent', JSON.stringify(ok.json?.suggested));
    row(helm, 'models: hermes-3-70b servable entry', models.some((m) => /Hermes-3-Llama/i.test(m.id)));
  } catch (e) { row(helm, 'models catalogue', false, e.message); }

  // ---- ping semantics
  try {
    const engine = await api(helm, '/api/ping', { method: 'POST', body: { id: 'claude-code', provider: 'claude' } });
    // The engine is not offered any more, but the probe must still answer
    // truthfully: no credential is "not probed", never "failed".
    row(helm, 'ping: hidden engine → no-probe (not failed)', engine.json?.ok === null, engine.json?.note);
    const proxy = await api(helm, '/api/ping', { method: 'POST', body: { id: 'gpt-oss-120b', provider: 'farmproxy' }, timeout: 45_000 });
    row(helm, 'ping: farmproxy model answers', proxy.json?.ok === true, `${proxy.json?.ms}ms`);
  } catch (e) { row(helm, 'ping routes', false, e.message); }

  // ---- studio / reflection
  try {
    const stt = await api(helm, '/api/studio/stt-models');
    row(helm, 'stt-models served', Array.isArray(stt.json?.models) && stt.json.models.length >= 1, stt.json?.models?.join(','));
    const presets = await api(helm, '/api/studio/reflect-presets', { timeout: 60_000 });
    const ids = (presets.json?.presets ?? []).map((p) => p.id);
    row(helm, 'reflect presets full/summary/actions/reminders',
      ['full', 'summary', 'actions', 'reminders'].every((x) => ids.includes(x)), ids.join(','));
    row(helm, 'reflect model probed (chain)', typeof presets.json?.model === 'string', presets.json?.model);

    const prep1 = await api(helm, '/api/studio/reflect-prepare', {
      method: 'POST', timeout: 60_000,
      body: { contact: 'Matrix Test', file: 'matrix.m4a', preset: 'summary', transcript: 'We agreed to meet on Monday at nine.' },
    });
    row(helm, 'reflect-prepare returns prompt+callId',
      typeof prep1.json?.prompt === 'string' && typeof prep1.json?.callId === 'string',
      `prior=${prep1.json?.priorCount}`);
    const prep2 = await api(helm, '/api/studio/reflect-prepare', {
      method: 'POST', timeout: 60_000,
      body: { contact: 'Matrix Test', file: 'matrix2.m4a', preset: 'summary', transcript: 'Follow-up call about Monday.' },
    });
    row(helm, 'reflect memory: prior call injected',
      prep2.json?.priorCount >= 1 && /EARLIER CALLS WITH Matrix Test/.test(prep2.json?.prompt ?? ''));
    const calls = await api(helm, '/api/calls');
    row(helm, 'call history lists rows', (calls.json?.calls ?? []).some((c) => c.contact === 'Matrix Test'));
    const attach = await api(helm, `/api/calls/${prep1.json?.callId}/thread`, { method: 'POST', body: { threadId: 'test-thread' } });
    row(helm, 'call history thread attach', attach.json?.ok === true);
  } catch (e) { row(helm, 'reflection routes', false, e.message); }

  // ---- home watcher / telemetry
  try {
    const events = await api(helm, '/api/tuya/events?since=0');
    row(helm, 'home events ring served', Array.isArray(events.json?.events), `${events.json?.events?.length} rows`);
    const keys = (events.json?.events ?? []).map((e) => e.key);
    row(helm, 'home events: no duplicate keys', new Set(keys).size === keys.length);
    const devices = await api(helm, '/api/tuya/devices', { timeout: 45_000 });
    row(helm, 'devices snapshot', (devices.json?.devices ?? []).length >= 8, `${devices.json?.devices?.length} devices`);
    const stats = await api(helm, '/api/tuya/stats?days=7', { timeout: 45_000 });
    row(helm, 'telemetry stats aggregates', (stats.json?.perSwitch ?? []).length >= 3, `${stats.json?.perSwitch?.length} switches`);
    const history = await api(helm, '/api/tuya/history?hours=48', { timeout: 30_000 });
    row(helm, 'telemetry history rows', Array.isArray(history.json?.events), `${history.json?.events?.length} rows`);
    const insights = await api(helm, '/api/studio/home-insights', { timeout: 60_000 });
    row(helm, 'insights prompt assembled', (insights.json?.prompt ?? '').length > 500, `${insights.json?.prompt?.length} chars, ${insights.json?.model}`);
    let shadow = await api(helm, '/api/tuya/shadow/0000000000000000000011', { timeout: 30_000 });
    if (typeof shadow.json?.status?.switch_1 !== 'boolean') {
      shadow = await api(helm, '/api/tuya/shadow/0000000000000000000011', { timeout: 30_000 }); // cloud reads flake; one retry
    }
    // A verify read must be an observation of the device, not the inventory
    // snapshot: 'snapshot' here means a command could have been reported failed
    // off pre-write state.
    const via = shadow.json?.via ?? 'none';
    row(helm, `shadow verify (expect ${cfg.lan ? 'lan' : 'bridge'})`,
      typeof shadow.json?.status?.switch_1 === 'boolean' && via === (cfg.lan ? 'lan' : 'bridge'), `via=${via}`);
  } catch (e) { row(helm, 'home routes', false, e.message); }

  // ---- ACT: lamp toggle pair (LAN helm only; reverts state)
  if (cfg.lan && !SKIP_ACT) {
    try {
      const on = await api(helm, '/api/tuya/command', {
        method: 'POST', timeout: 45_000,
        body: { device_id: '0000000000000000000011', code: 'switch_1', value: true },
      });
      const off = await api(helm, '/api/tuya/command', {
        method: 'POST', timeout: 45_000,
        body: { device_id: '0000000000000000000011', code: 'switch_1', value: false },
      });
      row(helm, 'ACT lamp on+off via LAN', on.json?.via === 'lan' && off.json?.via === 'lan' && off.json?.ok === true);
    } catch (e) { row(helm, 'ACT lamp toggle', false, e.message); }
  } else {
    row(helm, 'ACT lamp toggle', null, SKIP_ACT ? 'skipped by TILLER_MATRIX_SKIP_ACT' : 'lan-less helm — cloud path proven elsewhere');
  }

  // ---- engines
  if (SKIP_ACT) row(helm, 'engine turns', null, 'skipped by TILLER_MATRIX_SKIP_ACT');
  else {
    try {
      const start = await rpc(helm, 'thread/start', {
        model: 'gpt-oss-120b', modelProvider: 'farmproxy',
        approvalPolicy: 'never', sandboxPolicy: { mode: 'read-only' },
      });
      const tid = start.json?.result?.thread?.id;
      const watcher = watchTurn(helm, tid);
      await rpc(helm, 'turn/start', {
        threadId: tid, clientUserMessageId: `matrix-${Date.now()}`, effort: 'low',
        input: [{ type: 'text', text: 'Reply with exactly: OK', text_elements: [] }],
        model: 'gpt-oss-120b',
      });
      const turn = await watcher;
      row(helm, 'engine codex@farmproxy turn', turn.status === 'completed' && /OK/i.test(turn.reply), `${turn.model}·${turn.provider}`);
      row(helm, 'provenance stamped on turn', turn.model === 'gpt-oss-120b' && turn.provider === 'farmproxy');
      await rpc(helm, 'thread/archive', { threadId: tid });
    } catch (e) { row(helm, 'engine codex@farmproxy', false, e.message); }

    try {
      const start = await rpc(helm, 'thread/start', { engine: 'hermes' });
      const tid = start.json?.result?.thread?.id;
      if (!tid) throw new Error(JSON.stringify(start.json).slice(0, 120));
      const watcher = watchTurn(helm, tid);
      await rpc(helm, 'turn/start', {
        threadId: tid, clientUserMessageId: `matrix-h-${Date.now()}`,
        input: [{ type: 'text', text: 'Reply with the single word: ready', text_elements: [] }],
      });
      const turn = await watcher;
      row(helm, 'engine hermes gateway turn', turn.status === 'completed' && turn.reply.length > 0, `${turn.model}·${turn.provider}`);
    } catch (e) { row(helm, 'engine hermes gateway', false, e.message); }
  }

  // ---- robustness: malformed input must produce a clean JSON error
  // (controlled status + {error}), never a crash — and the helm must
  // still serve afterwards. No probe here reaches the tuya bridge or any
  // engine upstream; everything fails inside the helm process.
  try {
    const expectClean = async (name, path, opts, statuses) => {
      const res = await api(helm, path, { ...opts, raw: true });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-JSON is a failure */ }
      const clean = statuses.includes(res.status) && json && typeof json.error === 'string';
      row(helm, `robust: ${name}`, clean, `${res.status} ${String(json?.error ?? text).slice(0, 50)}`);
    };
    await expectClean('rpc method wrong type', '/api/rpc',
      { method: 'POST', body: { method: 42 } }, [400]);
    await expectClean('rpc unknown claude method', '/api/rpc',
      { method: 'POST', body: { method: 'thread/no-such-op', params: { threadId: 'claude-00000000-0000-0000-0000-000000000000' } } }, [400, 502]);
    await expectClean('queue rejects non-array input', '/api/rpc',
      { method: 'POST', body: { method: 'turn/queue', params: { threadId: 'claude-00000000-0000-0000-0000-000000000000', input: 'plain string' } } }, [400, 502]);
    await expectClean('queue rejects oversized text', '/api/rpc',
      { method: 'POST', body: { method: 'turn/queue', params: { threadId: 'claude-00000000-0000-0000-0000-000000000000', input: [{ type: 'text', text: 'x'.repeat(40_000), text_elements: [] }] } } }, [400, 502]);
    const rawBody = await fetch(cfg.base + '/api/rpc', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: '{not json',
      signal: AbortSignal.timeout(15_000),
    });
    row(helm, 'robust: malformed JSON body', rawBody.status >= 400 && rawBody.status < 500, `${rawBody.status}`);
    const noAuth = await api(helm, '/api/rpc', { method: 'POST', body: { method: 'thread/list' }, token: false, raw: true });
    row(helm, 'robust: rpc requires auth', noAuth.status === 401, `${noAuth.status}`);
    const tuyaNoAuth = await api(helm, '/api/tuya/command', { method: 'POST', body: {}, token: false, raw: true });
    row(helm, 'robust: tuya command requires auth', tuyaNoAuth.status === 401, `${tuyaNoAuth.status}`);
    const alive = await api(helm, '/api/session', { timeout: 15_000 });
    row(helm, 'robust: helm alive after fuzz', alive.status === 200, `${alive.status}`);
  } catch (e) { row(helm, 'robustness probes', false, e.message); }

  // ---- misc surfaces
  try {
    const push = await api(helm, '/api/push/key');
    row(helm, 'push key served', typeof push.json?.key === 'string' || typeof push.json?.publicKey === 'string' || push.status === 200);
    const approvals = await api(helm, '/api/approvals');
    row(helm, 'approvals surface', Array.isArray(approvals.json?.approvals));
    const sessions = await api(helm, '/api/claude/sessions?limit=5', { timeout: 45_000 });
    row(helm, 'claude sessions browser', Array.isArray(sessions.json?.sessions), `${sessions.json?.sessions?.length} rows`);
  } catch (e) { row(helm, 'misc surfaces', false, e.message); }
}

async function main() {
  // Targets: the laptop helm if it answers, then every registered public workspace.
  if (!only || only === 'laptop') {
    try {
      HELMS.laptop = { base: 'http://127.0.0.1:4173', token: mintSession(laptopSecret(), TTL), lan: true, private: false };
      await fetch(HELMS.laptop.base + '/version.json', { signal: AbortSignal.timeout(3_000) });
    } catch (e) {
      delete HELMS.laptop;
      row('laptop', 'laptop helm reachable', only === 'laptop' ? false : null, `not running (retired since 2026-09-24): ${e.cause?.code ?? e.message}`);
    }
  }
  for (const w of registry.workspaces) {
    if (!w.domain || (only && only !== w.id && !SMOKE)) continue;
    // Smoke tests keep every workspace minted: isolation rows need each one's session.
    try {
      HELMS[w.id] = { base: `https://${w.domain}`, token: mintOnHost(w.env, TTL), lan: false, private: Boolean(w.socket), test: !only || only === w.id };
    } catch (e) {
      row(w.id, 'session minted on the VPS', false, e.message);
    }
  }
  if (HELMS.laptop && HELMS.owner) {
    // The laptop helm and the VPS owner may share a signing secret; that is not a leak between workspaces.
    const res = await api('owner', '/api/session', { bearer: HELMS.laptop.token }).catch(() => null);
    if (res?.json?.authenticated) HELMS.laptop.sharedSecretWith = 'owner';
  }
  const builds = {};
  for (const helm of Object.keys(HELMS)) {
    if (HELMS[helm].test === false) continue;
    console.log(`\n===== ${helm} (${HELMS[helm].base}) =====`);
    builds[helm] = await smokeHelm(helm);
    if (!SMOKE && !HELMS[helm].private) await fullHelm(helm);
  }
  const served = [...new Set(Object.values(builds).filter(Boolean))];
  if (Object.keys(builds).length > 1) row('all', 'release: every helm serves one build', served.length === 1, served.join(' vs '));

  const fails = rows.filter((r) => r.ok === false);
  console.log(`\n===== matrix${SMOKE ? ' (smoke)' : ''}: ${rows.filter((r) => r.ok === true).length} pass, ${fails.length} fail, ${rows.filter((r) => r.ok === null).length} skip =====`);
  for (const f of fails) console.log(`FAILED: [${f.helm}] ${f.name} — ${f.note}`);
  process.exit(fails.length ? 1 : 0);
}

if (process.argv[1]?.endsWith('/test-matrix.mjs')) await main();
