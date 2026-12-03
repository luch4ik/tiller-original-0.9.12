/**
 * Regression: a turn's terminal status must be classified from the result
 * event's structured fields only. The bug this pins down: a refusal/API-error
 * whose human-readable text mentioned "interruptions" was mislabeled as an
 * interrupted turn instead of a failed one.
 *
 * Run: npm test  (node --test via tsx)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resultStatus, toolItemFor } from './claude.js';
import { ClaudeEngine } from './claude.js';

test('clean success result → completed', () => {
  // Shape taken from a real `claude -p --output-format json` result event.
  const event = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    stop_reason: 'end_turn',
    terminal_reason: 'completed',
    result: 'Paris',
  };
  assert.equal(resultStatus(event), 'completed');
});

test('API error mentioning "interruptions" in the text → failed, not interrupted', () => {
  const event = {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    result:
      'API Error: the request was rejected; repeated interruptions were reported. ' +
      'Further interruptions may occur.',
  };
  assert.equal(resultStatus(event), 'failed');
});

test('interrupt markers in any structured field → interrupted', () => {
  const markers = [
    'interrupt',
    'interrupted',
    'interruption',
    'user_interrupt',
    'abort',
    'aborted',
    'aborting',
    'aborted_streaming',
    'cancelled',
    'canceled',
    'user_cancelled',
    'user_canceled',
  ];
  for (const marker of markers) {
    for (const field of ['subtype', 'stop_reason', 'terminal_reason']) {
      assert.equal(
        resultStatus({ [field]: marker, is_error: true }),
        'interrupted',
        `${field}=${marker}`,
      );
    }
  }
});

test('interruption wins over is_error — a cancelled turn is not a failed one', () => {
  const event = { subtype: 'success', stop_reason: 'aborted', is_error: true };
  assert.equal(resultStatus(event), 'interrupted');
});

test('marker must match the whole field, not a substring', () => {
  // Anchoring: structured values that merely contain an interrupt word are
  // not cancellations.
  assert.equal(resultStatus({ subtype: 'not_interrupted_exactly', is_error: true }), 'failed');
  assert.equal(resultStatus({ stop_reason: 'interruptions', is_error: false }), 'completed');
});

test('is_error without interrupt markers → failed', () => {
  assert.equal(resultStatus({ subtype: 'error_max_turns', is_error: true }), 'failed');
});

test('empty or missing fields, no error → completed', () => {
  assert.equal(resultStatus({}), 'completed');
  assert.equal(resultStatus({ is_error: false }), 'completed');
  assert.equal(resultStatus(undefined), 'completed');
});

function parkedQuestionEngine() {
  const engine = new ClaudeEngine();
  const { id } = engine.startThread({ cwd: null });
  const writes: string[] = [];
  const stdin = {
    destroyed: false,
    writableEnded: false,
    write: (value: string) => {
      writes.push(value);
      return true;
    },
  };
  const proc = { killed: false, exitCode: null, stdin };
  const thread = (engine as any).threads.get(id);
  thread.proc = proc;
  (engine as any).onControlRequest(thread, {
    request_id: 'ask-1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: {
        questions: [
          { question: 'Pick a color', options: [{ label: 'red' }] },
          { question: 'Pick a color', options: [{ label: 'blue' }] },
        ],
      },
    },
  });
  return { engine, id, thread, writes };
}

test('duplicate AskUserQuestion text still releases one grouped response', () => {
  const { engine, writes } = parkedQuestionEngine();
  const [first, second] = engine.listClarifies();
  assert.ok(first && second);

  engine.resolveClarify(first.id, 'red');
  assert.equal(writes.length, 0, 'the group must wait for the second dock answer');
  engine.resolveClarify(second.id, 'blue');
  assert.equal(writes.length, 1);
  const response = JSON.parse(writes[0]);
  assert.deepEqual(response.response.response.updatedInput.answers, { 'Pick a color': 'blue' });
  assert.equal(engine.listClarifies().length, 0);
});

test('dead Claude process does not consume a clarify question', () => {
  const { engine, thread } = parkedQuestionEngine();
  const [question] = engine.listClarifies();
  thread.proc = null;
  assert.throws(() => engine.resolveClarify(question.id, 'red'), /no longer running/);
  assert.equal(engine.listClarifies().length, 2);
});

test('Claude process exit clears pending clarify questions', () => {
  const { engine, thread } = parkedQuestionEngine();
  const resolved: unknown[] = [];
  engine.on('notification', (event) => {
    if (event.method === 'tiller/clarifyResolved') resolved.push(event.params);
  });
  (engine as any).onProcExit(thread, 1);
  assert.equal(engine.listClarifies().length, 0);
  assert.equal(resolved.length, 2);
});

// ------------------------------------------------------------ child lifecycle

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { CLAUDE_TIMING } from './claude.js';

type Note = { method: string; params: any };

/** An engine whose thread holds a scripted stand-in for the child process. */
function scriptedEngine(stateFile: string | null = null) {
  const engine = new ClaudeEngine(stateFile);
  const notes: Note[] = [];
  engine.on('notification', (note: Note) => notes.push(note));
  const { id } = engine.startThread({ cwd: null });
  const thread = (engine as any).threads.get(id);
  const writes: any[] = [];
  const signals: string[] = [];
  const proc = {
    killed: false, exitCode: null as number | null, signalCode: null as string | null,
    stdin: { destroyed: false, writableEnded: false, write: (line: string) => { writes.push(JSON.parse(line)); return true; }, end: () => {} },
    kill: (signal: string) => { signals.push(signal); proc.killed = true; return true; },
  };
  thread.proc = proc;
  const event = (value: unknown) => (engine as any).onEvent(thread, value);
  const exit = () => (engine as any).onProcExit(thread, null, proc);
  return { engine, id, thread, proc, writes, signals, notes, event, exit };
}

const completions = (notes: Note[]) => notes.filter(note => note.method === 'turn/completed').map(note => note.params.turn);
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

test('a message that cannot reach the child leaves no turn running', () => {
  const { engine, id, thread, proc, notes } = scriptedEngine();
  proc.stdin.write = () => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }); };
  assert.throws(() => engine.startTurn(id, 'hello'), /could not take the message/);
  assert.equal(thread.running, false);
  assert.equal(notes.some(note => note.method === 'turn/started'), false);
});

test('an approval for a child that died is reported abandoned, not applied', () => {
  const { engine, thread, proc, notes } = scriptedEngine();
  (engine as any).onControlRequest(thread, { request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
  const [approval] = engine.listApprovals();
  proc.exitCode = 1;
  assert.throws(() => engine.resolveApproval(approval.id, 'accept'), /no longer running/);
  assert.deepEqual(notes.at(-1), { method: 'tiller/approvalResolved', params: { id: approval.id, decision: 'abandoned' } });
});

test('a steer queued past the end of a turn is answered inside the same turn', () => {
  const { engine, id, thread, writes, notes, event } = scriptedEngine();
  const { turnId } = engine.startTurn(id, 'first');
  engine.steer(id, 'and also this');
  assert.equal(writes.length, 2);
  event({ type: 'result', subtype: 'success' });
  assert.equal(completions(notes).length, 0, 'the first result is held while the steer is queued');
  event({ type: 'stream_event', event: { type: 'message_start' } });
  event({ type: 'result', subtype: 'success' });
  assert.deepEqual(completions(notes), [{ id: turnId, status: 'completed' }]);
  assert.equal(thread.running, false);
});

test('a steer folded in at a tool boundary closes the turn after a short silence', async () => {
  const grace = CLAUDE_TIMING.queuedInputGraceMs;
  CLAUDE_TIMING.queuedInputGraceMs = 10;
  try {
    const { engine, id, notes, event } = scriptedEngine();
    engine.startTurn(id, 'first');
    engine.steer(id, 'folded');
    event({ type: 'result', subtype: 'success' });
    assert.equal(completions(notes).length, 0);
    await tick(30);
    assert.equal(completions(notes).length, 1);
    // The CLI answering a still-queued message later opens a turn of its own.
    event({ type: 'stream_event', event: { type: 'message_start' } });
    assert.equal(notes.filter(note => note.method === 'turn/started').length, 2);
    event({ type: 'result', subtype: 'success' });
    assert.equal(completions(notes).length, 2);
  } finally { CLAUDE_TIMING.queuedInputGraceMs = grace; }
});

test('an interrupt the child ignores ends the child and the turn as interrupted', async () => {
  const grace = CLAUDE_TIMING.interruptGraceMs;
  CLAUDE_TIMING.interruptGraceMs = 10;
  try {
    const { engine, id, writes, signals, notes, exit } = scriptedEngine();
    const { turnId } = engine.startTurn(id, 'long job');
    engine.interrupt(id);
    assert.equal(writes.at(-1).request.subtype, 'interrupt');
    await tick(30);
    assert.deepEqual(signals, ['SIGTERM']);
    exit();
    assert.deepEqual(completions(notes), [{ id: turnId, status: 'interrupted' }]);
  } finally { CLAUDE_TIMING.interruptGraceMs = grace; }
});

test('a silent child is stopped and its turn fails with the reason', check => {
  check.mock.timers.enable({ apis: ['setTimeout'] });
  const silence = CLAUDE_TIMING.turnSilenceMs;
  CLAUDE_TIMING.turnSilenceMs = 20;
  try {
    const { engine, id, thread, signals, notes, event, exit } = scriptedEngine();
    engine.startTurn(id, 'hang');
    const refresh = check.mock.method(thread.watchdog, 'refresh');
    check.mock.timers.tick(10);
    event({ type: 'stream_event', event: { type: 'ping' } }); // output resets the clock
    // Node's mock timers do not reschedule Timeout.refresh(); assert the
    // reset call separately, then advance far enough for a silent timeout.
    assert.equal(refresh.mock.callCount(), 1);
    assert.deepEqual(signals, []);
    check.mock.timers.tick(30);
    assert.deepEqual(signals, ['SIGTERM']);
    exit();
    assert.match(completions(notes)[0].error.message, /no output/);
  } finally { CLAUDE_TIMING.turnSilenceMs = silence; }
});

test('a turn parked on a human is never failed for silence', async () => {
  const silence = CLAUDE_TIMING.turnSilenceMs;
  CLAUDE_TIMING.turnSilenceMs = 10;
  try {
    const { engine, id, thread, signals } = scriptedEngine();
    engine.startTurn(id, 'needs approval');
    (engine as any).onControlRequest(thread, { request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
    await tick(40);
    assert.deepEqual(signals, []);
    engine.archive(id);
  } finally { CLAUDE_TIMING.turnSilenceMs = silence; }
});

test('an idle child is stopped between turns without failing anything', async () => {
  const idle = CLAUDE_TIMING.childIdleMs;
  CLAUDE_TIMING.childIdleMs = 10;
  try {
    const { engine, id, signals, notes, event, exit } = scriptedEngine();
    engine.startTurn(id, 'quick');
    event({ type: 'result', subtype: 'success' });
    await tick(30);
    assert.deepEqual(signals, ['SIGTERM']);
    exit();
    assert.deepEqual(completions(notes).map(turn => turn.status), ['completed']);
  } finally { CLAUDE_TIMING.childIdleMs = idle; }
});

test('permission mode and cwd survive a restart instead of widening to acceptEdits', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-claude-state-'));
  try {
    const file = path.join(dir, 'claude-threads.json');
    const first = new ClaudeEngine(file);
    const { id } = first.startThread({ cwd: path.join(dir, 'work'), mode: 'read' });
    const restarted = new ClaudeEngine(file);
    restarted.resumeThread(id);
    const thread = (restarted as any).threads.get(id);
    assert.equal(thread.mode, 'plan');
    assert.equal(thread.cwd, path.join(dir, 'work'));
    // A thread not reopened since the restart still records a mode change.
    const other = 'claude-00000000-0000-4000-8000-000000000001';
    restarted.setMode(other, 'ask');
    assert.equal((new ClaudeEngine(file) as any).threads.size, 0);
    const again = new ClaudeEngine(file);
    again.resumeThread(other);
    assert.equal((again as any).threads.get(other).mode, 'manual');
    again.archive(id);
    const after = new ClaudeEngine(file);
    after.resumeThread(id);
    assert.equal((after as any).threads.get(id).mode, 'acceptEdits');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a child whose input pipe breaks fails its turn instead of crashing the helm', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-claude-bin-'));
  const bin = path.join(dir, 'claude');
  writeFileSync(bin, '#!/bin/sh\nexec cat >/dev/null\n');
  chmodSync(bin, 0o755);
  const previous = process.env.TILLER_CLAUDE_BIN;
  process.env.TILLER_CLAUDE_BIN = bin;
  try {
    const engine = new ClaudeEngine();
    engine.on('log', () => {});
    const notes: Note[] = [];
    engine.on('notification', (note: Note) => notes.push(note));
    const { id } = engine.startThread({ cwd: dir });
    engine.startTurn(id, 'hello');
    const proc = (engine as any).threads.get(id).proc;
    assert.ok(proc.stdin.listenerCount('error') > 0, 'stdin errors have a listener');
    // What a child dying mid-write looks like: unlistened, this throws out of
    // the event loop and the helm exits.
    proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await once(proc, 'exit');
    assert.match(completions(notes)[0].error.message, /stopped reading its input/);
  } finally {
    if (previous === undefined) delete process.env.TILLER_CLAUDE_BIN; else process.env.TILLER_CLAUDE_BIN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude tool fields stay within 32 KiB for large writes edits and generic arguments', () => {
  const huge = 'א'.repeat(50_000);
  for (const [tool, input] of [
    ['Write', { file_path: '/tmp/a', content: huge }],
    ['Edit', { file_path: '/tmp/a', old_string: huge, new_string: huge }],
    ['Read', { path: '/tmp/a', arbitrary: huge }],
  ] as const) {
    const item = toolItemFor('bounded', tool, input).item as any;
    const field = item.changes?.[0]?.diff ?? item.arguments;
    assert.ok(Buffer.byteLength(field) <= 32_768);
    assert.match(field, /truncated/);
  }
});

// ------------------------------------------------- stream-json drift (2.1.28x)

const approvalWrites = (writes: any[]) => writes.filter(write => write.type === 'control_response').map(write => write.response);

test('a withdrawn prompt (control_cancel_request) leaves the docks, so nothing stale parks the turn', () => {
  const { engine, id, thread, notes, event } = scriptedEngine();
  engine.startTurn(id, 'go');
  (engine as any).onControlRequest(thread, { request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
  (engine as any).onControlRequest(thread, {
    request_id: 'ask-1',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'a' }] }] } },
  });
  assert.equal(engine.listApprovals().length, 1);
  assert.equal(engine.listClarifies().length, 1);
  event({ type: 'control_cancel_request', request_id: 'perm-1' });
  assert.equal(engine.listApprovals().length, 0);
  assert.equal(engine.listClarifies().length, 1, 'only the withdrawn request goes');
  event({ type: 'control_cancel_request', request_id: 'ask-1' });
  assert.equal(engine.listClarifies().length, 0);
  assert.ok(notes.some(note => note.method === 'tiller/approvalResolved' && note.params.decision === 'cancelled'));
  assert.ok(notes.some(note => note.method === 'tiller/clarifyResolved' && note.params.reason === 'cancelled'));
});

test('an MCP elicitation parks in the dock and answers with an action, never an error', () => {
  const { engine, id, thread, writes, event } = scriptedEngine();
  engine.startTurn(id, 'use the tool');
  (engine as any).onControlRequest(thread, {
    request_id: 'el-1',
    request: {
      subtype: 'elicitation', mcp_server_name: 'github', message: 'Confirm the repo',
      requested_schema: { type: 'object', properties: { repo: { type: 'string', default: 'tiller' }, force: { type: 'boolean' } } },
    },
  });
  const [form] = engine.listApprovals();
  assert.equal(form.method, 'mcpServer/elicitation/request');
  assert.equal(form.params.serverName, 'github');
  assert.equal(form.params.mode, 'form');
  assert.equal(approvalWrites(writes).length, 0, 'nothing is answered until the owner decides');
  engine.resolveApproval(form.id, 'accept');
  assert.deepEqual(approvalWrites(writes).at(-1), { subtype: 'success', request_id: 'el-1', response: { action: 'accept', content: { repo: 'tiller' } } });

  (engine as any).onControlRequest(thread, {
    request_id: 'el-2',
    request: { subtype: 'elicitation', mcp_server_name: 'linear', message: 'Sign in', mode: 'url', url: 'https://example.test/auth', elicitation_id: 'e2' },
  });
  const [url] = engine.listApprovals();
  assert.match(String(url.params.reason), /https:\/\/example\.test\/auth/);
  engine.resolveApproval(url.id, 'decline');
  assert.deepEqual(approvalWrites(writes).at(-1), { subtype: 'success', request_id: 'el-2', response: { action: 'decline' } });

  (engine as any).onControlRequest(thread, {
    request_id: 'el-3',
    request: { subtype: 'elicitation', mcp_server_name: 'linear', message: 'Sign in', mode: 'url', url: 'https://example.test/a', elicitation_id: 'e3' },
  });
  event({ type: 'system', subtype: 'elicitation_complete', mcp_server_name: 'linear', elicitation_id: 'e3' });
  assert.equal(engine.listApprovals().length, 0, 'a URL elicitation finished elsewhere leaves the dock');
});

test('a result with no turn open closes nothing', () => {
  const { engine, id, notes, event } = scriptedEngine();
  engine.startTurn(id, 'one');
  event({ type: 'result', subtype: 'success', num_turns: 1 });
  // Background-task completions answered by the CLI on its own: empty results.
  event({ type: 'result', subtype: 'success', num_turns: 0, result: '' });
  event({ type: 'result', subtype: 'success', num_turns: 0, result: '' });
  assert.equal(completions(notes).length, 1);
  assert.ok(completions(notes).every(turn => typeof turn.id === 'string'));
});

test('queued_turn_count 0 closes a steered turn at once instead of waiting out the grace', () => {
  const { engine, id, notes, event } = scriptedEngine();
  const { turnId } = engine.startTurn(id, 'first');
  engine.steer(id, 'folded in');
  event({ type: 'result', subtype: 'success', queued_turn_count: 0 });
  assert.deepEqual(completions(notes), [{ id: turnId, status: 'completed' }]);
});

test('an error result reports its errors, not just its subtype', () => {
  const { engine, id, notes, event } = scriptedEngine();
  engine.startTurn(id, 'go');
  event({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Credit balance is too low'] });
  assert.equal(completions(notes)[0].error.message, 'Credit balance is too low');
});

test('compactions, slash-command output, warnings and API retries reach the transcript', () => {
  const { engine, id, thread, notes, event } = scriptedEngine();
  engine.startTurn(id, '/context');
  const items = () => notes.filter(note => note.method === 'item/completed').map(note => note.params.item)
    .filter(item => item.type !== 'userMessage');
  event({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 1 } });
  event({ type: 'system', subtype: 'local_command_output', content: '\u001b[1mContext\u001b[0m 12k / 200k' });
  event({ type: 'system', subtype: 'informational', level: 'warning', content: 'A Stop hook prevented continuation' });
  event({ type: 'system', subtype: 'informational', level: 'info', content: 'transcript-only line' });
  event({ type: 'system', subtype: 'init', tools: [] });
  assert.deepEqual(items().map(item => item.type), ['contextCompaction', 'agentMessage', 'tiller/sys']);
  assert.equal(items()[1].text, 'Context 12k / 200k');
  assert.equal(items()[2].kind, 'notice');

  event({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 4000, error_status: 529, error: 'server_error' });
  const progress = () => notes.filter(note => note.method === 'tiller/turnProgress').map(note => note.params.message);
  assert.deepEqual(progress(), ['API retry 2/10 in 4s (529)']);
  event({ type: 'stream_event', event: { type: 'message_start' } });
  assert.deepEqual(progress(), ['API retry 2/10 in 4s (529)', null], 'the next output clears the retry line');
  assert.equal(thread.running, true);
});

test('a tool the CLI denied by rule or mode ends declined, not failed', () => {
  const { engine, id, notes, event } = scriptedEngine();
  engine.startTurn(id, 'go');
  event({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'rm -rf /' } }] } });
  event({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 'toolu_1', message: 'denied by rule' });
  event({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'Permission denied' }] } });
  const closed = notes.filter(note => note.method === 'item/completed').map(note => note.params.item).at(-1);
  assert.equal(closed.status, 'declined');
});
