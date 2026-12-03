#!/usr/bin/env node
/**
 * Live-session deep matrix — the queue/steer feature tested end to end
 * against a VICTIM SESSION THIS SCRIPT OWNS (never an owner session):
 *
 *   1. spawn `claude` inside tmux in ~/tmp/tiller-smoke-b (neutral prompts)
 *   2. helm sees it live → thread is watching + terminal-valid
 *   3. queue → chip present → cancel → gone           (durable queue)
 *   4. terminal-send lands as a real TUI turn          (send now)
 *   5. terminal-interrupt stops a running turn, steer lands after (Esc+turn)
 *   6. queue → kill the terminal → auto-delivery as takeover turn
 *
 * Cleanup kills the tmux session and archives the thread.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const BASE = (process.env.TILLER_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const TOKEN = process.env.TILLER_TOKEN
  || readFileSync(`${process.env.HOME}/.config/tiller/env`, 'utf8').match(/TILLER_TOKEN=(.*)/)[1].trim();
const CLAUDE = process.env.TILLER_CLAUDE_BIN || `${process.env.HOME}/.local/bin/claude`;
// Production Claude wrappers use their own tmux server (`-L agent-claude`).
// Testing on tmux's default socket gave a false green while real sessions
// could not be steered. Keep the canonical wrapper-shaped session name so the
// helm must resolve the same socket path it sees in normal use.
const TMUX_SOCKET = 'agent-claude';
const TMUX_NAME = `claude-${Date.now()}`;
const CWD = `${process.env.HOME}/tmp/tiller-smoke-b`;

const rows = [];
const row = (name, ok, note = '') => {
  rows.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? ` — ${note}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, params) {
  const res = await fetch(`${BASE}/api/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method}: ${JSON.stringify(body?.error ?? res.status).slice(0, 120)}`);
  return body.result;
}

const tmux = (...args) => execFileSync('tmux', ['-L', TMUX_SOCKET, ...args], { encoding: 'utf8' });

function liveRegistry() {
  const dir = `${process.env.HOME}/.claude/sessions`;
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try { out.push(JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'))); } catch { /* racing */ }
  }
  return out;
}

execFileSync('mkdir', ['-p', CWD]);
const before = new Set(liveRegistry().map((s) => s.sessionId).filter(Boolean));

// 1. victim: interactive claude in tmux, told to idle politely.
tmux('new-session', '-d', '-s', TMUX_NAME, '-c', CWD,
  `${CLAUDE} --dangerously-skip-permissions "Reply with only the word: ready"`);
let sessionId = null;
for (let i = 0; i < 60 && !sessionId; i += 1) {
  await sleep(2000);
  const fresh = liveRegistry().find((s) => s.sessionId && !before.has(s.sessionId)
    && (s.cwd ?? '').includes('tiller-smoke-b'));
  if (fresh) sessionId = fresh.sessionId;
}
row('victim session registered', Boolean(sessionId), sessionId ?? 'never appeared');
if (!sessionId) process.exit(1);
const threadId = `claude-${sessionId}`;

try {
  // give the TUI a beat to finish its first turn
  await sleep(8000);

  // 2. watching + terminal validity
  const status = await rpc('thread/status', { threadId });
  row('watching (readOnly) while terminal holds it', status?.readOnly === true);
  row('tmux terminal validated', status?.terminal?.available === true, status?.terminal?.kind ?? '');

  // 3. queue → cancel
  const q1 = await rpc('turn/queue', {
    threadId, clientUserMessageId: `lm-${Date.now()}`,
    input: [{ type: 'text', text: 'What is the capital of France?', text_elements: [] }],
  });
  const q1id = q1?.queued?.id;
  row('queue accepted', Boolean(q1id));
  await rpc('turn/queue/cancel', { threadId, queueId: q1id });
  const afterCancel = await rpc('thread/status', { threadId });
  row('cancel empties the durable queue', (afterCancel?.queued ?? []).length === 0);

  // 4. send-now → a real TUI turn
  await rpc('turn/terminal-send', {
    threadId,
    input: [{ type: 'text', text: 'Reply with only the word: GREEN', text_elements: [] }],
  });
  let sawGreen = false;
  for (let i = 0; i < 30 && !sawGreen; i += 1) {
    await sleep(3000);
    const pane = tmux('capture-pane', '-p', '-t', TMUX_NAME);
    sawGreen = /GREEN/.test(pane);
  }
  row('terminal-send landed as a real turn', sawGreen);

  // 5. interrupt & steer: start a slow turn, Escape it, steer a new one
  await rpc('turn/terminal-send', {
    threadId,
    input: [{ type: 'text', text: 'Please run the shell command: sleep 90', text_elements: [] }],
  });
  await sleep(6000); // let the turn spin up
  await rpc('turn/terminal-interrupt', { threadId });
  await sleep(2500);
  await rpc('turn/terminal-send', {
    threadId,
    input: [{ type: 'text', text: 'Reply with only the word: VIOLET', text_elements: [] }],
  });
  let sawViolet = false;
  for (let i = 0; i < 30 && !sawViolet; i += 1) {
    await sleep(3000);
    sawViolet = /VIOLET/.test(tmux('capture-pane', '-p', '-t', TMUX_NAME));
  }
  row('interrupt then steer produced the steered reply', sawViolet);

  // 6. queue then release → auto takeover delivery
  const q2 = await rpc('turn/queue', {
    threadId, clientUserMessageId: `lm2-${Date.now()}`,
    input: [{ type: 'text', text: 'Reply with only the word: COPPER', text_elements: [] }],
  });
  row('second queue accepted', Boolean(q2?.queued?.id));
  tmux('kill-session', '-t', TMUX_NAME); // terminal releases the session
  let delivered = false;
  for (let i = 0; i < 40 && !delivered; i += 1) {
    await sleep(3000);
    const resumed = await rpc('thread/resume', { threadId }).catch(() => null);
    const turns = resumed?.thread?.turns ?? [];
    delivered = JSON.stringify(turns).includes('COPPER');
  }
  row('queued message auto-delivered on release', delivered);
} finally {
  try { tmux('kill-session', '-t', TMUX_NAME); } catch { /* already gone */ }
  await rpc('thread/archive', { threadId }).catch(() => {});
}

const fails = rows.filter((r) => !r.ok).length;
console.log(`live matrix: ${rows.length - fails} pass, ${fails} fail`);
process.exit(fails ? 1 : 0);
