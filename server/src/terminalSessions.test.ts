import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { RolloutParser, stopTerminalWatch, watchTerminalPanes, terminalId, terminalPanes, terminalSend, terminalThread, terminalStatus, terminalNamingContext, codexDraftPresent, rolloutTurns, rolloutCommand, rolloutOutput, capText, ROLLOUT_OUTPUT_CAP, ROLLOUT_COMMAND_CAP } from './terminalSessions.js';

async function terminalFixture(name: string, source: (root: string) => string, check: (pane: Awaited<ReturnType<typeof terminalPanes>>[number], root: string) => Promise<void>, wrapped = false) {
  const root = mkdtempSync(join(tmpdir(), 'tiller-terminal-regression-'));
  const script = join(root, '@openai/codex/bin/codex.js');
  const socket = `agent-codex-regression-${name}-${process.pid}`;
  mkdirSync(join(root, '@openai/codex/bin'), { recursive: true });
  writeFileSync(script, source(root));
  const launcher = join(root, 'codex-model-controls.py');
  writeFileSync(launcher, `import subprocess, time\nsubprocess.run(['node', ${JSON.stringify(script)}])\ntime.sleep(60)\n`);
  try {
    execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', name, wrapped ? 'python3 ' + launcher + ' run' : 'node ' + script]);
    const deadline = Date.now() + 8000;
    let pane;
    while (Date.now() < deadline) {
      pane = (await terminalPanes()).find(candidate => candidate.socket === socket);
      if (pane && execFileSync('tmux', ['-L', socket, 'capture-pane', '-p', '-t', pane.target]).toString().includes('FIXTURE_READY')) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(pane, 'fixture must be discoverable');
    await check(pane, root);
  } finally {
    try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }); } catch {}
    rmSync(join(process.env.TMUX_TMPDIR || '/tmp', 'tmux-' + process.getuid!(), socket), { force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

function heldRollouts(root: string, sources: Array<{ id: string; source: unknown; text: string }>): string {
  const directory = join(root, 'sessions/2026/09/27');
  mkdirSync(directory, { recursive: true });
  const files = sources.map(entry => {
    const file = join(directory, `rollout-${entry.id}.jsonl`);
    writeFileSync(file, [
      { type: 'session_meta', payload: { id: entry.id, source: entry.source } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: entry.id } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: entry.text }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    return file;
  });
  return `const fs = require('node:fs'); const descriptors = ${JSON.stringify(files)}.map(file => fs.openSync(file, 'a')); console.log('FIXTURE_READY'); setInterval(() => {}, 1000);`;
}

test('the terminal reads its main rollout even when a subagent owns an earlier descriptor', async () => {
  await terminalFixture('root-log', root => heldRollouts(root, [
    { id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'main', depth: 1 } } }, text: 'CHILD_ONLY' },
    { id: 'main', source: 'cli', text: 'MAIN_ONLY' },
  ]), async pane => {
    const thread = await terminalThread(pane.id);
    assert.match(JSON.stringify(thread.turns), /MAIN_ONLY/);
    assert.doesNotMatch(JSON.stringify(thread.turns), /CHILD_ONLY/);
  });
});

test('AI naming reads only primary user prompts without writing to the terminal or transcript', async () => {
  await terminalFixture('session-naming', root => heldRollouts(root, [
    { id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'main', depth: 1 } } }, text: 'CHILD_ONLY' },
    { id: 'main', source: 'cli', text: 'ASSISTANT_ONLY' },
  ]), async (pane, root) => {
    const file = join(root, 'sessions/2026/09/27/rollout-main.jsonl');
    appendFileSync(file, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Give live sessions clear task names' }] } }) + '\n');
    const before = readFileSync(file, 'utf8');
    const screen = execFileSync('tmux', ['-L', pane.socket, 'capture-pane', '-p', '-t', pane.target]).toString();
    const context = await terminalNamingContext(pane.id);
    assert.equal(context?.identity, 'main');
    assert.deepEqual(context?.prompts, ['Give live sessions clear task names']);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(execFileSync('tmux', ['-L', pane.socket, 'capture-pane', '-p', '-t', pane.target]).toString(), screen);
  });
});

test('a changed rollout is immediately readable after a status poll, including its final update', async () => {
  await terminalFixture('fresh-log', root => heldRollouts(root, [{ id: 'main', source: 'cli', text: 'BEFORE' }]), async (pane, root) => {
    const first = await terminalThread(pane.id);
    const before = await terminalStatus(pane.id);
    appendFileSync(join(root, 'sessions/2026/09/27/rollout-main.jsonl'), [
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FINAL_UPDATE' }] } },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const after = await terminalStatus(pane.id);
    assert.notEqual(after.rolloutSize, before.rolloutSize);
    const latest = await terminalThread(pane.id);
    assert.notEqual(latest, first);
    assert.match(JSON.stringify(latest.turns), /FINAL_UPDATE/);
    assert.equal(latest.turns.at(-1)?.status, 'completed');
  });
});

test('multiline Unicode is one bracketed paste followed by a separate submission', async () => {
  await terminalFixture('paste', root => `
    const fs = require('node:fs');
    process.stdin.setRawMode(true);
    process.stdin.on('data', bytes => fs.appendFileSync(${JSON.stringify(join(root, 'input'))}, bytes));
    process.stdout.write('\\x1b[?2004hFIXTURE_READY\\n');
  `, async (pane, root) => {
    const text = 'First line\nשלום 🧭\nThird line';
    await terminalSend(pane.id, text);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(readFileSync(join(root, 'input'), 'utf8'), '\x1b[200~' + text + '\x1b[201~\r');
  });
});

test('a terminal in tmux copy mode refuses sends without modifying its input', async () => {
  await terminalFixture('copy-mode', () => "process.stdin.resume(); console.log('FIXTURE_READY');", async pane => {
    execFileSync('tmux', ['-L', pane.socket, 'copy-mode', '-t', pane.target]);
    await assert.rejects(terminalSend(pane.id, 'MUST_NOT_BE_SENT'), /copy mode/i);
  });
});

test('terminal retries with the same client ID paste once and conflicting retries are rejected', async () => {
  await terminalFixture('retry', root => `
    const fs = require('node:fs');
    process.stdin.setRawMode(true);
    process.stdin.on('data', bytes => fs.appendFileSync(${JSON.stringify(join(root, 'input'))}, bytes));
    process.stdout.write('\\x1b[?2004hFIXTURE_READY\\n');
  `, async (pane, root) => {
    await Promise.all([
      terminalSend(pane.id, 'ONCE\r\nשלום', { clientId: 'same-request' }),
      terminalSend(pane.id, 'ONCE\r\nשלום', { clientId: 'same-request' }),
    ]);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(readFileSync(join(root, 'input'), 'utf8'), '\x1b[200~ONCE\nשלום\x1b[201~\r');
    await assert.rejects(terminalSend(pane.id, 'DIFFERENT', { clientId: 'same-request' }), /already used/);
  });
});

test('rollout message identities survive movement of the tail window', () => {
  const earlier = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'earlier שלום' }] } }) + '\n';
  const latest = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'latest' }] } }) + '\n';
  const complete = rolloutTurns(earlier + latest, 0, 'main')[0].items;
  const tail = rolloutTurns(latest, Buffer.byteLength(earlier), 'main')[0].items;
  assert.equal(complete[1].id, tail[0].id);
  assert.notEqual(complete[0].id, complete[1].id);
});

test('Codex placeholders are not drafts and existing composer input stays protected', () => {
  assert.equal(codexDraftPresent('\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\n\x1b[0m \nstatus'), false);
  assert.equal(codexDraftPresent('› earlier message\nanswer\n\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\n'), false);
  assert.equal(codexDraftPresent('\x1b[1m›\x1b[0m unfinished laptop input\n\nstatus'), true);
  assert.equal(codexDraftPresent('›\n  second line of a draft\n\nstatus'), true);
  assert.equal(codexDraftPresent('FIXTURE_READY\n'), false);
});

test('an existing laptop draft is never concatenated with a remote send', async () => {
  await terminalFixture('draft', () => "process.stdin.resume(); console.log('FIXTURE_READY\\n› DO_NOT_TOUCH');", async pane => {
    await assert.rejects(terminalSend(pane.id, 'REMOTE_MESSAGE'), /unsent draft/);
    const screen = execFileSync('tmux', ['-L', pane.socket, 'capture-pane', '-p', '-t', pane.target]).toString();
    assert.match(screen, /DO_NOT_TOUCH/);
    assert.doesNotMatch(screen, /REMOTE_MESSAGE/);
  });
});

test('live rollout keeps real roles, tool output and ongoing turn status', () => {
  const rows = [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'real-turn' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'call', name: 'exec', arguments: '{}' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call', output: 'real output' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'latest answer' }] } },
  ];
  const raw = rows.map(r => JSON.stringify(r)).join('\n');
  const [turn] = rolloutTurns(raw + '\n{unfinished');
  assert.equal(turn.status, 'inProgress');
  assert.equal(turn.items[0].type, 'userMessage');
  assert.equal(turn.items[1].aggregatedOutput, 'real output');
  assert.equal(turn.items[2].text, 'latest answer');
  assert.equal(rolloutTurns(raw + '\n' + JSON.stringify({type:'event_msg',payload:{type:'task_complete'}}))[0].status, 'completed');
});

test('terminal identity changes when a pane or process is replaced', () => {
  assert.notEqual(terminalId('a', '%1', 1, 2), terminalId('a', '%1', 1, 3));
  assert.notEqual(terminalId('a', '%1', 1, 2), terminalId('b', '%1', 1, 2));
});

test('a dead pane hides only itself, never the live agents sharing its tmux server', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tiller-terminal-test-'));
  const script = join(root, '@openai/codex/bin/codex.js');
  mkdirSync(join(root, '@openai/codex/bin'), { recursive: true });
  writeFileSync(script, "setInterval(() => {}, 1000);");
  const socket = 'agent-codex-qc-dead-' + process.pid;
  try {
    // remain-on-exit keeps the pane with a pid that no longer exists in /proc —
    // exactly the state a finished wrapper leaves behind on a shared socket.
    // The session starts on a long-lived command: with `true` it can exit and
    // destroy the session before remain-on-exit is set (seen in autodeploy).
    execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', 'tiller-qc-dead', 'sleep 60']);
    execFileSync('tmux', ['-L', socket, 'set-option', '-t', 'tiller-qc-dead', 'remain-on-exit', 'on']);
    execFileSync('tmux', ['-L', socket, 'respawn-pane', '-k', '-t', 'tiller-qc-dead', 'true']);
    execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', 'tiller-qc-live', 'node ' + script]);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(execFileSync('tmux', ['-L', socket, 'list-panes', '-a', '-F', '#{pane_dead}']).toString().split('\n').filter(Boolean).sort().join(','), '0,1');
    const panes = (await terminalPanes()).filter(p => p.socket === socket);
    assert.equal(panes.length, 1);
    assert.equal(panes[0].title, 'tiller-qc-live');
    assert.equal(panes[0].wrapper, 'codex-qc-dead-' + process.pid);
    assert.deepEqual(panes[0].clients, []);
  } finally {
    try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }); } catch {}
    // kill-server leaves the socket file behind; each leaked file cost the
    // helm a tmux fork per inventory until 2026-09-19.
    rmSync(join(process.env.TMUX_TMPDIR || '/tmp', 'tmux-' + process.getuid!(), socket), { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('live bridge reads and sends only to a validated disposable terminal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tiller-terminal-test-'));
  const script = join(root, '@openai/codex/bin/codex.js');
  mkdirSync(join(root, '@openai/codex/bin'), { recursive: true });
  writeFileSync(script, "process.stdin.setEncoding('utf8'); console.log('QC_READY'); process.stdin.on('data', s => console.log('QC_RECEIVED:' + s.trim()));");
  const socket = 'agent-codex-qc-' + process.pid;
  try {
    execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', 'tiller-qc', 'node ' + script]);
    // Node in the pane needs a moment to start; under a loaded machine far
    // more than 200 ms (the autodeploy gate failed on exactly this, 2026-09-19).
    const screenHas = async (id: string, pattern: RegExp, deadlineMs: number) => {
      const until = Date.now() + deadlineMs;
      for (;;) {
        const text = (await terminalThread(id)).turns[0].items[0].text as string;
        if (pattern.test(text)) return text;
        if (Date.now() > until) return text;
        await new Promise(r => setTimeout(r, 100));
      }
    };
    let pane = (await terminalPanes()).find(p => p.socket === socket);
    for (let i = 0; i < 40 && !pane; i++) { await new Promise(r => setTimeout(r, 100)); pane = (await terminalPanes()).find(p => p.socket === socket); }
    assert.ok(pane);
    assert.match(await screenHas(pane.id, /QC_READY/, 8000), /QC_READY/);
    await terminalSend(pane.id, 'AWAY_DELIVERY_OK');
    assert.match(await screenHas(pane.id, /QC_RECEIVED:AWAY_DELIVERY_OK/, 5000), /QC_RECEIVED:AWAY_DELIVERY_OK/);
    await assert.rejects(terminalSend(pane.id, '\x1b[31m'), /plain text/);
    await assert.rejects(terminalSend(terminalId(socket, pane.target, pane.pid, pane.start + 1), 'wrong owner'), /changed owner/);
    execFileSync('tmux', ['-L', socket, 'kill-server']);
    await assert.rejects(terminalThread(pane.id), /changed owner/);
  } finally {
    try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }); } catch {}
    // kill-server leaves the socket file behind; each leaked file cost the
    // helm a tmux fork per inventory until 2026-09-19.
    rmSync(join(process.env.TMUX_TMPDIR || '/tmp', 'tmux-' + process.getuid!(), socket), { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('live rollout items unwrap exec wrappers and content blocks, and never carry inline images or unbounded text', () => {
  // Codex unified exec tool: JS wrapper around the shell command.
  assert.equal(rolloutCommand('exec', 'text(await tools.exec_command({cmd:"ls -la \\"x y\\"\\ngit status",workdir:"/tmp",max_output_tokens:2000}));'), 'ls -la "x y"\ngit status');
  // Single-quoted JS literal with escapes.
  assert.equal(rolloutCommand('exec', "text(await tools.exec_command({cmd:'for r in a b; do printf \"\\\\n%s\" \"$r\"; done',workdir:'/home/example'}))"), 'for r in a b; do printf "\\n%s" "$r"; done');
  assert.equal(rolloutCommand('exec', "image((await tools.view_image({path:'/tmp/x.png'})))"), "exec image((await tools.view_image({path:'/tmp/x.png'})))");
  // Plain JSON arguments (shell tool) and argv arrays.
  assert.equal(rolloutCommand('shell', '{"command":["rg","-n","foo"]}'), 'rg -n foo');
  assert.equal(rolloutCommand('shell', { cmd: 'echo hi' }), 'echo hi');
  // Unknown shapes keep the old `name args` form, capped.
  assert.equal(rolloutCommand('exec', '{}'), 'exec {}');
  assert.ok(rolloutCommand('exec', 'x'.repeat(50_000)).length <= ROLLOUT_COMMAND_CAP + 80);
  // Content blocks: text joined, exec envelope unwrapped, images never inlined.
  const env = JSON.stringify({ chunk_id: 'a', wall_time_seconds: 0.1, exit_code: 1, original_token_count: 3, output: 'hello\nworld' });
  const out = rolloutOutput([
    { type: 'input_text', text: 'Script completed\nOutput:\n' },
    { type: 'input_text', text: env },
    { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(4_000_000) },
  ]);
  assert.equal(out, 'Script completed\nOutput:\n\nhello\nworld\n[exit 1]\n[image]');
  assert.ok(!out.includes('AAAA'));
  // A multi-megabyte single line is capped with an explicit marker.
  const big = rolloutOutput('z'.repeat(3_000_000));
  assert.ok(big.length <= ROLLOUT_OUTPUT_CAP + 80, String(big.length));
  assert.match(big, /characters omitted/);
  assert.equal(capText('short', 100), 'short');
});


test('Python model launcher exposes the actual Codex owner, reads its log and stops accepting input when that owner exits', async () => {
  await terminalFixture('python-owner', root => heldRollouts(root, [
    { id: 'wrapped-main', source: 'cli', text: 'WRAPPED_CONVERSATION' },
  ]).replace("setInterval(() => {}, 1000);", `process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.on('data', chunk => { fs.appendFileSync(${JSON.stringify(join(root, 'input'))}, chunk); });`), async (pane, root) => {
    assert.notEqual(pane.pid, pane.rootPid, 'owner is the Codex child, not the persistent Python launcher');
    assert.equal((await terminalStatus(pane.id)).rolloutId, 'wrapped-main');
    assert.match(JSON.stringify((await terminalThread(pane.id)).turns), /WRAPPED_CONVERSATION/);
    await terminalSend(pane.id, 'FIXTURE_ONLY');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.match(readFileSync(join(root, 'input'), 'utf8'), /FIXTURE_ONLY/);
    process.kill(pane.pid, 'SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 150));
    process.kill(pane.rootPid, 0); // the wrapper survives, but it must not own the old thread
    await assert.rejects(terminalSend(pane.id, 'MUST_NOT_SEND'), /closed or changed owner/);
  }, true);
});


test('Codex pane renames and owner exit trigger inventory updates without a Claude registry change', async () => {
  await terminalFixture('presence-watch', () => "console.log('FIXTURE_READY'); setInterval(() => {}, 1000);", async pane => {
    let changes = 0;
    const stop = watchTerminalPanes(() => { changes++; }, 50);
    const waitFor = async (condition: () => boolean) => {
      const deadline = Date.now() + 5000;
      while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(condition(), 'inventory update arrived');
    };
    try {
      await waitFor(() => changes > 0);
      const initial = changes;
      execFileSync('tmux', ['-L', pane.socket, 'rename-session', '-t', pane.title, 'presence-renamed']);
      await waitFor(() => changes > initial);
      const renamed = changes;
      process.kill(pane.pid, 'SIGTERM');
      await waitFor(() => changes > renamed);
    } finally { stop(); }
  });
});


test('incremental rollout parsing preserves tool calls and only returns changed items', () => {
  const parser = new RolloutParser();
  const raw = [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-one' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'call-one', name: 'exec', arguments: '{"cmd":"ls"}' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n';
  parser.append(raw, 0, 'test');
  const appended = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-one', output: 'done' } }) + '\n';
  const events = parser.append(appended, Buffer.byteLength(raw), 'test');
  assert.equal(events[0].method, 'item/completed');
  assert.equal(events[0].params.item.id, 'call-one');
  assert.equal(events[0].params.item.aggregatedOutput, 'done');
  const delta = parser.snapshot(Buffer.byteLength(raw));
  assert.equal(delta[0].items.length, 1);
  assert.equal(delta[0].items[0].id, 'call-one');
  assert.equal(parser.snapshot()[0].items.length, 2);
});

test('Codex filesystem appends push items and one completion, and resume deltas omit old history', async () => {
  await terminalFixture('push-delta', root => heldRollouts(root, [{ id: 'main', source: 'cli', text: 'HISTORY_ONLY' }]), async (pane, root) => {
    const events: Array<{ method: string; params: any }> = [];
    try {
      const first = await terminalThread(pane.id, { emit: (method, params) => events.push({ method, params }) });
      assert.equal(events.length, 0, 'hydration never replays notifications');
      const file = join(root, 'sessions/2026/09/27/rollout-main.jsonl');
      const line = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FRESH_REPLY_א' }] } }) + '\n';
      const bytes = Buffer.from(line);
      // A torn Unicode row must wait for its newline without producing a damaged item.
      appendFileSync(file, bytes.subarray(0, bytes.length - 5));
      await terminalThread(pane.id);
      assert.equal(events.length, 0);
      appendFileSync(file, bytes.subarray(bytes.length - 5));
      appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }) + '\n');
      const deadline = Date.now() + 5000;
      while (!events.some(event => event.method === 'turn/completed') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(events.filter(event => event.method === 'turn/completed').length, 1);
      assert.equal(events.find(event => event.method === 'item/completed')?.params.item.text, 'FRESH_REPLY_א');
      const delta = await terminalThread(pane.id, { sinceVersion: (first as any).rolloutVersion });
      assert.equal((delta as any).delta, true);
      assert.doesNotMatch(JSON.stringify(delta.turns), /HISTORY_ONLY/);
      assert.match(JSON.stringify(delta.turns), /FRESH_REPLY_א/);
      const unchanged = await terminalThread(pane.id, { sinceVersion: (delta as any).rolloutVersion });
      assert.deepEqual(unchanged.turns, []);
      assert.equal(events.filter(event => event.method === 'turn/completed').length, 1);
    } finally { stopTerminalWatch(pane.id); }
  });
});
