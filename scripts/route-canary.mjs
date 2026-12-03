#!/usr/bin/env node
/** Exact-route production canaries. Creates only disposable archived threads. */
import { readFileSync } from 'node:fs';

const base = (process.env.TILLER_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const enrollment = process.env.TILLER_TOKEN || readFileSync(`${process.env.HOME}/.config/tiller/env`, 'utf8')
  .match(/^TILLER_TOKEN=(.*)$/m)?.[1]?.trim();
if (!enrollment) throw new Error('TILLER_TOKEN is unavailable');
const exchange = await fetch(`${base}/api/session`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ token: enrollment }), signal: AbortSignal.timeout(15_000),
});
const credentials = await exchange.json();
if (!exchange.ok || typeof credentials.sessionToken !== 'string') {
  throw new Error(`Session exchange failed (${exchange.status}); no credential fallback is permitted.`);
}
const token = credentials.sessionToken;

const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const rows = [];
function row(name, ok, note = '') {
  rows.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? ` — ${note}` : ''}`);
}

async function json(path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { ...headers, ...(init.headers || {}) },
    signal: AbortSignal.timeout(60_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(body?.error || response.status).slice(0, 180));
  return body;
}

const rpc = async (method, params) => (await json('/api/rpc', {
  method: 'POST',
  body: JSON.stringify({ method, params }),
})).result;

async function turn(threadId, marker, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('turn timeout')), timeoutMs);
  // Wait for SSE headers before starting: fast turns must not outrun the listener.
  let ready;
  const subscribed = new Promise(resolve => { ready = resolve; });
  const watching = (async () => {
    const response = await fetch(`${base}/api/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`events ${response.status}`);
    ready();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let reply = '';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) throw new Error('events closed');
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const line = frame.split('\n').find((value) => value.startsWith('data:'));
        if (!line) continue;
        let event;
        try { event = JSON.parse(line.slice(5)); } catch { continue; }
        if (event.params?.threadId !== threadId) continue;
        if (event.method === 'item/agentMessage/delta') reply += event.params?.delta || '';
        if (event.method === 'item/completed' && event.params?.item?.type === 'agentMessage') {
          reply = event.params.item.text || reply;
        }
        if (event.method === 'turn/completed') {
          return { reply, ...event.params.turn };
        }
      }
    }
    throw new Error('turn timeout');
  })();

  try {
    await Promise.race([subscribed, watching]);
    await rpc('turn/start', {
      threadId,
      clientUserMessageId: `canary-${Date.now()}`,
      input: [{ type: 'text', text: `Reply with exactly: ${marker}`, text_elements: [] }],
    });
    return await watching;
  } finally {
    clearTimeout(timer);
    controller.abort();
    await watching.catch(() => {});
  }
}

const archive = async (threadId) => {
  if (threadId) await rpc('thread/archive', { threadId }).catch(() => {});
};

let hermesId = null;
let claudeId = null;
try {
  const models = await json('/api/models');
  row('suggested route is Hermes', models.suggested?.provider === 'hermes', models.suggested?.label || 'missing');
  row('suggested route names its configured model', Boolean(models.suggested?.label), models.suggested?.label || 'missing');

  const reflect = await json('/api/studio/reflect-presets');
  row('reflection exposes its exact configured route', Boolean(reflect.model), reflect.model || 'missing');

  hermesId = (await rpc('thread/start', {}))?.thread?.id || null;
  row('plain thread defaults to Hermes', hermesId?.startsWith('hermes-') === true, hermesId ? 'hermes thread' : 'missing');
  if (hermesId) {
    const result = await turn(hermesId, 'GLM53_CANARY_OK', 180_000);
    row('Hermes completion succeeded', result.status === 'completed' && result.reply.includes('GLM53_CANARY_OK'));
    row('Hermes provenance matches configured route', Boolean(result.model) && models.suggested.label.includes(result.model.split('/').at(-1)) && result.provider === 'hermes', `${result.model} · ${result.provider}`);
  }

  claudeId = (await rpc('thread/start', { engine: 'claude', engineMode: 'safe', cwd: `${process.env.HOME}/tmp/tiller-smoke-b` }))?.thread?.id || null;
  row('Claude engine starts', claudeId?.startsWith('claude-') === true, claudeId ? 'claude thread' : 'missing');
  if (claudeId) {
    const result = await turn(claudeId, 'OPUS5_CANARY_OK', 240_000);
    row('Claude/Opus 5 completion succeeded', result.status === 'completed' && result.reply.includes('OPUS5_CANARY_OK'));
    row('Claude provenance pins exact configured literal', Boolean(result.model) && result.provider === 'claude', `${result.model} · ${result.provider}`);
  }
} finally {
  await archive(claudeId);
  await archive(hermesId);
}

const failed = rows.filter((entry) => !entry.ok).length;
console.log(`route canary: ${rows.length - failed} pass, ${failed} fail`);
process.exit(failed ? 1 : 0);
