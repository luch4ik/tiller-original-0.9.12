/** Real off-LAN control proof against an isolated echo fixture, never user agents. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { sessionToken } from './away-check.mjs';
const root = mkdtempSync(join(tmpdir(), 'tiller-away-canary-'));
const script = join(root, '@openai/codex/bin/codex.js');
const socket = 'agent-codex-away-' + process.pid;
const host = JSON.parse(readFileSync(new URL('../docs/ops/workspaces.json', import.meta.url), 'utf8')).host;
try {
  mkdirSync(join(root, '@openai/codex/bin'), { recursive: true });
  const sessions = join(root, 'sessions/2026/09/27');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(script, `
    const fs = require('node:fs');
    const directory = ${JSON.stringify(sessions)};
    const child = fs.openSync(directory + '/rollout-child.jsonl', 'a');
    fs.writeSync(child, JSON.stringify({type:'session_meta',payload:{id:'child',source:{subagent:{thread_spawn:{parent_thread_id:'main',depth:1}}}}}) + '\\n');
    fs.writeSync(child, JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'WRONG_SUBAGENT'}]}}) + '\\n');
    const main = fs.openSync(directory + '/rollout-main.jsonl', 'a');
    fs.writeSync(main, JSON.stringify({type:'session_meta',payload:{id:'main',source:'cli'}}) + '\\n');
    fs.writeSync(main, JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'AWAY_READY'}]}}) + '\\n');
    fs.writeSync(main, JSON.stringify({type:'event_msg',payload:{type:'task_complete'}}) + '\\n');
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdout.write('\\x1b[?2004hAWAY_READY\\n');
    let input = '', counter = 0;
    process.stdin.on('data', chunk => {
      input += chunk;
      const start = input.indexOf('\\x1b[200~'), end = input.indexOf('\\x1b[201~');
      if (start < 0 || end < start || !input.slice(end + 6).includes('\\r')) return;
      const text = input.slice(start + 6, end);
      input = input.slice(input.indexOf('\\r', end + 6) + 1);
      const rows = [
        {type:'event_msg',payload:{type:'task_started',turn_id:'turn-' + ++counter}},
        {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}},
        {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'AWAY_RECEIVED:' + text}]}},
        {type:'event_msg',payload:{type:'task_complete'}},
      ];
      fs.writeSync(main, rows.map(row => JSON.stringify({...row,timestamp:new Date().toISOString()})).join('\\n') + '\\n');
      console.log('AWAY_RECEIVED_' + counter);
    });
  `);
  execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', socket, 'node ' + script]);
  await new Promise(r => setTimeout(r, 250));
  const source = [
    'const token = ' + JSON.stringify(sessionToken()) + ';',
    'const name = ' + JSON.stringify(socket) + ';',
    'async function api(path, body) { const r = await fetch("https://tiller.example.invalid" + path, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }',
    'const list = await api("/api/claude/sessions?limit=120");',
    'const row = list.sessions.find(s => s.title === name); if (!row) throw new Error("Canary not discovered from VPS");',
    'const rpc = (method, params = {}) => api("/api/rpc", {method,params:{threadId:row.id,...params}});',
    'const before = await rpc("thread/read"); if (before.result.thread.transcriptSource !== "live-rollout" || before.result.thread.rolloutId !== "main" || !JSON.stringify(before).includes("AWAY_READY") || JSON.stringify(before).includes("WRONG_SUBAGENT")) throw new Error("Not reading the main terminal rollout");',
    'const text = "OFF_HOME_OK\\nשלום 🧭\\nThis is one message.", clientId = "away-" + Date.now();',
    'const send = {clientId,input:[{type:"text",text}]};',
    'await rpc("turn/terminal-send", send); await rpc("turn/terminal-send", send);',
    'await new Promise(resolve => setTimeout(resolve, 250));',
    'const read = await rpc("thread/read"), items = read.result.thread.turns.flatMap(turn => turn.items);',
    'if (items.filter(item => item.type === "userMessage" && item.content?.some(part => part.text === text)).length !== 1 || !items.some(item => item.text === "AWAY_RECEIVED:" + text)) throw new Error("Exact multiline delivery or immediate read failed: " + JSON.stringify({source:read.result.thread.transcriptSource,items}));',
    'await rpc("turn/terminal-steer", {text:"STEER_OK",clientId:clientId + "-steer"});',
    'await new Promise(resolve => setTimeout(resolve, 250));',
    'const steered = await rpc("thread/read"); if (!steered.result.thread.turns.flatMap(turn => turn.items).some(item => item.text === "AWAY_RECEIVED:STEER_OK")) throw new Error("Steer delivery not observed");',
    'console.log("PASS VPS -> public HTTPS -> home laptop: main transcript, exact multiline Unicode, idempotent send, immediate read, steer");',
  ].join('\n');
  const result = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ControlPath=none', host, 'node --input-type=module'], { input: source, encoding: 'utf8', timeout: 60000 });
  assert.match(result, /PASS VPS/);
  console.log(result.trim());
} finally {
  try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }); } catch {}
  rmSync(join(process.env.TMUX_TMPDIR || '/tmp', 'tmux-' + process.getuid(), socket), { force: true });
  rmSync(root, { recursive: true, force: true });
}
