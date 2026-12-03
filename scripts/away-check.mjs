import { readFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
function signingSecret() {
  const raw = readFileSync(process.env.TILLER_ENV_FILE || process.env.HOME + '/.config/tiller/env', 'utf8');
  const secret = raw.match(/^TILLER_TOKEN=(.*)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  if (!secret) throw new Error('Missing signing configuration');
  return secret;
}
function sign(secret, payload) {
  return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
}
/** A short-lived ordinary session (server/src/auth.ts `ts1`). */
export function sessionToken() {
  return sign(signingSecret(), 'ts1.' + (Date.now() + 600000) + '.' + randomBytes(18).toString('base64url'));
}
/** The deploy-lane credential (`ts2…deploy…`): the only thing /api/deploy/prepare accepts. */
export function deployToken() {
  return sign(signingSecret(), 'ts2.' + (Date.now() + 600000) + '.deploy.' + randomBytes(18).toString('base64url'));
}
export async function request(base, path, body, token = sessionToken()) {
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(path + ': HTTP ' + response.status);
  return response.json();
}
if (process.argv[1]?.endsWith('/away-check.mjs')) {
  const base = process.env.TILLER_URL || 'https://tiller.example.invalid';
  const auth = await request(base, '/api/session');
  if (!auth.authenticated) throw new Error('Not authenticated');
  const inventory = await request(base, '/api/claude/sessions?limit=120');
  const terminals = inventory.sessions.filter(s => s.id.startsWith('terminal-'));
  console.log(JSON.stringify({ base, authenticated: true, desktop: inventory.desktop, codexTerminals: terminals.length,
    claudeRunning: inventory.sessions.filter(s => !s.id.startsWith('terminal-') && (s.live || s.detached)).length }));
  for (const row of terminals) {
    const { result } = await request(base, '/api/rpc', { method: 'thread/read', params: { threadId: row.id } });
    if (!result?.thread?.terminal?.available || !result.thread.turns?.length) throw new Error('Terminal unreadable');
    console.log('PASS readable, send capability advertised: ' + row.title);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const stream = await fetch(base + '/api/events', { headers: { authorization: 'Bearer ' + sessionToken() }, signal: controller.signal });
    const reader = stream.body.getReader();
    const first = await reader.read();
    if (!stream.ok || !new TextDecoder().decode(first.value).includes('ready')) throw new Error('SSE not ready');
    await reader.cancel();
    console.log('PASS public SSE ready');
  } finally { clearTimeout(timer); controller.abort(); }
}
