/**
 * Terminal echoes against the transcript shapes Claude Code 2.1.282 really writes (owner
 * 2026-10-24: "after sending message and coming back to it i see my message after the response and
 * then my message before it too"). A write the helm pasted must come back exactly once, under its
 * echo's id and clientId, from the live tail, from the resident history and from every
 * re-hydration — including one after a helm restart.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  catchUpWatch,
  configureTerminalEchoStore,
  echoCore,
  foldTerminalEchoRows,
  hydrateSession,
  noteTerminalEchoItem,
  queuedPromptRow,
  sameAttachments,
  stopWatch,
  watchSession,
  withQueuedPrompts,
} from './sessions.js';
import { ClaudeEngine } from './claude.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** A throwaway HOME whose ~/.claude holds the transcripts the SDK and the locator read. */
async function withClaudeHome(run: (home: string, projectDir: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'tiller-echo-home-'));
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const projectDir = join(home, '.claude', 'projects', '-tmp-echo');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  try {
    await run(home, projectDir);
  } finally {
    configureTerminalEchoStore(null);
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
    rmSync(home, { recursive: true, force: true });
  }
}

/** Rows shaped like Claude Code 2.1.282's: a parentUuid chain, queue operations beside it. */
function transcript(file: string, sessionId: string) {
  let last: string | null = null;
  let n = 0;
  writeFileSync(file, '');
  const nextUuid = () => `${sessionId.slice(0, 8)}-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const write = (entry: Record<string, unknown>) => appendFileSync(file, JSON.stringify(entry) + '\n');
  const chained = (entry: Record<string, unknown>, at: number) => {
    const uuid = nextUuid();
    write({ parentUuid: last, isSidechain: false, ...entry, uuid, sessionId, cwd: '/tmp', timestamp: new Date(at).toISOString(), version: '2.1.282' });
    last = uuid;
    return uuid;
  };
  return {
    user: (content: unknown, at = Date.now(), extra: Record<string, unknown> = {}) =>
      chained({ type: 'user', message: { role: 'user', content }, origin: { kind: 'human' }, ...extra }, at),
    reply: (text: string, at = Date.now()) =>
      chained({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }] } }, at),
    toolUse: (id: string, at = Date.now()) =>
      chained({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'make' } }] } }, at),
    toolResult: (id: string, at = Date.now()) =>
      chained({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: 'ok' }] } }, at),
    /** What the TUI logs about its prompt queue: no uuid, not part of the chain. */
    queue: (operation: string, content?: string, reason?: string) =>
      write({ type: 'queue-operation', operation, timestamp: new Date().toISOString(), sessionId, ...(content ? { content } : {}), ...(reason ? { reason } : {}) }),
    /** A prompt absorbed mid-turn: recorded only as this attachment. */
    queuedPrompt: (prompt: string, at = Date.now()) => chained({
      type: 'attachment',
      attachment: { type: 'queued_command', prompt, source_uuid: `src-${nextUuid()}`, commandMode: 'prompt', origin: { kind: 'human' }, timestamp: new Date(at).toISOString(), humanTurn: true },
    }, at),
  };
}

const textOf = (item: any): string => (item?.content ?? []).filter((part: any) => part?.type === 'text').map((part: any) => part.text).join('\n');
const userRows = (items: any[], words: string) => items.filter((item) => item.type === 'userMessage' && echoCore(textOf(item)) === echoCore(words));
const residentItems = (engine: ClaudeEngine, threadId: string): any[] => (engine.resumeThread(threadId).turns as any[]).flatMap((turn) => turn.items);
const indexOfText = (items: any[], text: string) => items.findIndex((item) => item.type === 'agentMessage' && item.text === text);

test('echo words: attachment lines, image chips and whitespace runs do not count', () => {
  assert.equal(echoCore('look at this\n\nAttached image "photo.jpg": /home/example/.config/tiller/uploads/a.jpg'), 'look at this');
  assert.equal(echoCore('[Image #3]look at this\n\nAttached image "photo.jpg":'), 'look at this', 'how Claude Code keeps that paste');
  assert.equal(echoCore('Attached image "b.jpg":[Image #4]just look\n\nAttached image "c.jpg":research it'), 'just look research it',
    'a merged paste may follow the colon directly');
  assert.equal(echoCore('one  \r\ntwo\t three'), 'one two three');
  assert.equal(echoCore('Attached image: /x/b.pdf'), '');
  // An attachment-only write has no words: its "Attached image …:" label still tells it from a laptop's own paste.
  assert.equal(sameAttachments('Attached image "shot.jpg": /up/x.jpg', 'Attached image "shot.jpg":[Image #1]'), true);
  assert.equal(sameAttachments('Attached image "shot.jpg": /up/x.jpg', '[Image #1]'), false);
  assert.equal(sameAttachments('Attached image: /x/b.pdf', 'Attached image: /x/c.pdf'), false);
});

test('a queued_command attachment reads as the user row the Agent SDK makes of it', () => {
  const entry = {
    parentUuid: 'p', type: 'attachment', uuid: 'att', timestamp: '2026-10-24T08:11:51.111Z',
    attachment: { type: 'queued_command', prompt: 'get all docs for all', source_uuid: 'src', commandMode: 'prompt', origin: { kind: 'human' } },
  };
  assert.deepEqual(queuedPromptRow(entry), {
    type: 'user', uuid: 'src', parentUuid: 'p', timestamp: '2026-10-24T08:11:51.111Z', isQueuedCommand: true,
    origin: { kind: 'human' }, message: { role: 'user', content: 'get all docs for all' },
  });
  assert.equal(queuedPromptRow({ ...entry, attachment: { ...entry.attachment, isMeta: true } }), null);
  assert.equal(queuedPromptRow({ type: 'attachment', uuid: 'x', attachment: { type: 'output_style' } }), null);
  assert.equal(queuedPromptRow({ type: 'user', uuid: 'u', message: { content: 'hi' } }), null);
});

test('queued prompts an older Agent SDK leaves out are put back at their place in the chain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-queued-'));
  try {
    const file = join(dir, 's.jsonl');
    const queued = (uuid: string, parentUuid: string, prompt: string) => ({
      parentUuid, type: 'attachment', uuid, timestamp: '2026-10-24T08:11:51.111Z',
      attachment: { type: 'queued_command', prompt, source_uuid: `src-${uuid}`, commandMode: 'prompt', origin: { kind: 'human' } },
    });
    const rows = [
      { parentUuid: null, type: 'user', uuid: 'u1', message: { content: 'fix it' } },
      { parentUuid: 'u1', type: 'assistant', uuid: 'a1', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
      { type: 'queue-operation', operation: 'enqueue', content: 'and the logs' },
      { parentUuid: 'a1', type: 'user', uuid: 'r1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'queue-operation', operation: 'remove', content: 'and the logs', reason: 'absorbed_mid_turn' },
      queued('q1', 'r1', 'and the logs'),
      queued('q2', 'q1', 'and the config'), // two absorbed at one boundary chain through each other
      { parentUuid: 'q2', type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: 'done' }] } },
      queued('q9', 'elsewhere', 'a branch this chain never reached'),
    ];
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const sdk = (uuids: string[]) => uuids.map((uuid) => ({ uuid, type: uuid.startsWith('a') ? 'assistant' : 'user' }));
    // What Agent SDK 0.3.247 returns: no trace of either prompt.
    const spliced = await withQueuedPrompts(sdk(['u1', 'a1', 'r1', 'a2']), file);
    assert.deepEqual(spliced.map((entry) => entry.uuid), ['u1', 'a1', 'r1', 'src-q1', 'src-q2', 'a2']);
    assert.deepEqual(spliced[3].message, { role: 'user', content: 'and the logs' });
    // What 0.3.310 returns: both already there, nothing to add.
    const current = sdk(['u1', 'a1', 'r1', 'src-q1', 'src-q2', 'a2']);
    assert.deepEqual((await withQueuedPrompts(current, file)).map((entry) => entry.uuid), current.map((entry) => entry.uuid));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a prompt sent while the turn runs is absorbed mid-turn: one row, as its echo, live and after a restart', async () => {
  await withClaudeHome(async (home, dir) => {
    const storeFile = join(home, 'state', 'terminal-echoes.json');
    configureTerminalEchoStore(storeFile);
    const sid = '0c0c0c0c-1111-4111-8111-111111111111';
    const tid = `claude-${sid}`;
    const t = transcript(join(dir, `${sid}.jsonl`), sid);
    const start = Date.now() - 120_000;
    t.user('fix the build', start);
    t.toolUse('toolu_1', start + 1_000);
    const engine = new ClaudeEngine(null);
    const disk = await hydrateSession(tid, sid);
    engine.primeThread(tid, { items: disk!.items, cwd: disk!.cwd, name: disk!.title });
    const emitted: any[] = [];
    const sink = engine.watchSink((_method, params) => { if (params?.item) emitted.push(params.item); });
    try {
      watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit: sink, deps: { isLive: async () => true } });
      // The phone sends while the build runs: the helm pastes, then echoes at once.
      const echo = noteTerminalEchoItem(tid, 'also check the logs', 'c1', false);
      sink('item/completed', { threadId: tid, item: echo });
      // Claude Code queues it and absorbs it at the next tool boundary — no user row at all.
      t.queue('enqueue', 'also check the logs');
      t.toolResult('toolu_1');
      t.queue('remove', 'also check the logs', 'absorbed_mid_turn');
      t.queuedPrompt('also check the logs');
      t.reply('Build fixed; the logs are clean.');
      await catchUpWatch(tid);

      const live = userRows(emitted, 'also check the logs');
      assert.deepEqual(live.map((item) => item.id), ['terminal-c1', 'terminal-c1'], 'the echo, then the transcript row under its id');
      assert.equal(live[1].clientId, 'c1');
      const resident = residentItems(engine, tid);
      assert.deepEqual(userRows(resident, 'also check the logs').map((item) => item.id), ['terminal-c1']);
      assert.ok(resident.findIndex((item) => item.id === 'terminal-c1') < indexOfText(resident, 'Build fixed; the logs are clean.'));

      // Eviction, then a helm restart: memory is gone; the attachment is the prompt's only record.
      stopWatch(tid, { forget: true });
      assert.ok(existsSync(storeFile), 'the echo store persisted');
      configureTerminalEchoStore(storeFile);
      const again = await hydrateSession(tid, sid);
      const rows = userRows(again!.items, 'also check the logs');
      assert.equal(rows.length, 1, 'shown once — not missing, not twice');
      assert.equal(rows[0].id, 'terminal-c1');
      assert.equal(rows[0].clientId, 'c1');
      assert.equal(rows[0].terminalInjected, true);
      assert.ok(again!.items.indexOf(rows[0]) < indexOfText(again!.items, 'Build fixed; the logs are clean.'), 'before the reply it got');
    } finally {
      stopWatch(tid, { forget: true });
    }
  });
});

test('a prompt queued until the turn ends keeps its echo identity long after any client window', async () => {
  await withClaudeHome(async (_home, dir) => {
    const sid = '0d0d0d0d-1111-4111-8111-111111111111';
    const tid = `claude-${sid}`;
    const t = transcript(join(dir, `${sid}.jsonl`), sid);
    const start = Date.now() - 20 * 60_000;
    t.user('refactor the parser', start);
    t.toolUse('toolu_1', start + 1_000);
    const engine = new ClaudeEngine(null);
    const disk = await hydrateSession(tid, sid);
    engine.primeThread(tid, { items: disk!.items, cwd: disk!.cwd, name: disk!.title });
    const emitted: any[] = [];
    const sink = engine.watchSink((_method, params) => { if (params?.item) emitted.push(params.item); });
    try {
      watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit: sink, deps: { isLive: async () => true } });
      const echo = noteTerminalEchoItem(tid, 'and add tests', 'c2', false);
      sink('item/completed', { threadId: tid, item: echo });
      t.queue('enqueue', 'and add tests');
      t.toolResult('toolu_1');
      t.reply('Parser refactored.');
      // Twelve minutes later the turn ends and the TUI takes the queued prompt as the next turn.
      t.queue('dequeue');
      t.user('and add tests', Date.now());
      t.reply('Tests added.');
      await catchUpWatch(tid);
      assert.deepEqual(userRows(emitted, 'and add tests').map((item) => item.id), ['terminal-c2', 'terminal-c2']);
      stopWatch(tid, { forget: true });
      const again = await hydrateSession(tid, sid);
      const rows = userRows(again!.items, 'and add tests');
      assert.deepEqual(rows.map((item) => item.id), ['terminal-c2']);
      const at = again!.items.indexOf(rows[0]);
      assert.ok(indexOfText(again!.items, 'Parser refactored.') < at && at < indexOfText(again!.items, 'Tests added.'));
    } finally {
      stopWatch(tid, { forget: true });
    }
  });
});

test('an image send Claude Code rewrote to a chip, and pastes it merged into one prompt, fold into their echoes', async () => {
  await withClaudeHome(async (_home, dir) => {
    const sid = '0e0e0e0e-1111-4111-8111-111111111111';
    const tid = `claude-${sid}`;
    const t = transcript(join(dir, `${sid}.jsonl`), sid);
    t.user('look at the menu', Date.now() - 60_000);
    t.reply('Looking.', Date.now() - 50_000);
    const engine = new ClaudeEngine(null);
    const disk = await hydrateSession(tid, sid);
    engine.primeThread(tid, { items: disk!.items, cwd: disk!.cwd, name: disk!.title });
    const emitted: any[] = [];
    const sink = engine.watchSink((_method, params) => { if (params?.item) emitted.push(params.item); });
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
    try {
      watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit: sink, deps: { isLive: async () => true } });
      const send = (text: string, clientId: string, images: string[] = []) => {
        const echo = noteTerminalEchoItem(tid, text, clientId, false, images);
        sink('item/completed', { threadId: tid, item: echo });
      };
      send('why is it so jarring?\n\nAttached image "a.jpg": /up/a.jpg', 'i1', ['/up/a.jpg']);
      t.user([{ type: 'text', text: '[Image #1]why is it so jarring?\n\nAttached image "a.jpg":' }, image]);
      t.reply('The frame pacing.');
      await catchUpWatch(tid);
      assert.deepEqual(userRows(emitted, 'why is it so jarring?').map((item) => item.id), ['terminal-i1', 'terminal-i1']);

      // Three sends, one prompt: the Enters after the image pastes were swallowed.
      send('just look at this\n\nAttached image "b.jpg": /up/b.jpg', 'm1', ['/up/b.jpg']);
      send('and this\n\nAttached image "c.jpg": /up/c.jpg', 'm2', ['/up/c.jpg']);
      send('research it', 'm3');
      t.user([{ type: 'text', text: '[Image #2]just look at this\n\nAttached image "b.jpg":[Image #3]and this\n\nAttached image "c.jpg":research it' }, image, image]);
      t.reply('Researching.');
      await catchUpWatch(tid);
      const merged = emitted.at(-2);
      assert.equal(merged.id, 'terminal-m1');
      assert.deepEqual(merged.absorbedIds, ['terminal-m2', 'terminal-m3']);
      assert.deepEqual(merged.absorbedClientIds, ['m2', 'm3']);
      const resident = residentItems(engine, tid).filter((item) => item.type === 'userMessage');
      assert.deepEqual(resident.map((item) => item.id), [disk!.items[0].id, 'terminal-i1', 'terminal-m1'], 'the absorbed echoes left the history');
      assert.deepEqual(resident[2].content.filter((part: any) => part.type === 'localImage' && part.path.startsWith('/up/')).map((part: any) => part.path),
        ['/up/b.jpg', '/up/c.jpg'], 'every write keeps its upload');

      stopWatch(tid, { forget: true });
      const again = (await hydrateSession(tid, sid))!.items.filter((item) => item.type === 'userMessage');
      assert.deepEqual(again.map((item) => item.id), [disk!.items[0].id, 'terminal-i1', 'terminal-m1']);
      assert.deepEqual(again[2].absorbedIds, ['terminal-m2', 'terminal-m3']);
    } finally {
      stopWatch(tid, { forget: true });
    }
  });
});

test('a live Codex terminal row takes its echo identity; an older message with the same words keeps its own', () => {
  const tid = 'terminal-laptop-codex-fixture';
  const before = Date.now() - 5 * 60_000;
  noteTerminalEchoItem(tid, 'continue\n\nAttached image "p.jpg": /up/p.jpg', 'k1', false, ['/up/p.jpg']);
  const old = { id: 'rollout-10', type: 'userMessage', content: [{ type: 'text', text: 'continue' }] };
  const fresh = { id: 'rollout-90', type: 'userMessage', content: [{ type: 'text', text: 'continue\n\nAttached image "p.jpg": /up/p.jpg' }] };
  const times = new Map([['rollout-10', before], ['rollout-90', Date.now()]]);
  foldTerminalEchoRows(tid, [old, fresh], (id) => times.get(id) ?? null);
  assert.equal(old.id, 'rollout-10', 'written before the paste: somebody else\'s "continue"');
  assert.equal(fresh.id, 'terminal-k1');
  assert.equal((fresh as any).clientId, 'k1');
  // The next snapshot copies the rows afresh: the binding by rollout id still applies.
  const reread = { id: 'rollout-90', type: 'userMessage', content: [{ type: 'text', text: 'continue' }] };
  foldTerminalEchoRows(tid, [reread], () => null);
  assert.equal(reread.id, 'terminal-k1');
  assert.deepEqual((reread as any).content.at(-1), { type: 'localImage', path: '/up/p.jpg' });
});

test('an undated snapshot binds a waiting write to its newest twin, and repeated writes in order', () => {
  const tid = 'terminal-laptop-undated-fixture';
  noteTerminalEchoItem(tid, 'yes', 'y1', false);
  noteTerminalEchoItem(tid, 'yes', 'y2', false);
  const row = (id: string) => ({ id, type: 'userMessage', content: [{ type: 'text', text: 'yes' }] });
  const older = row('rollout-5');
  const first = row('rollout-50');
  const second = row('rollout-60');
  foldTerminalEchoRows(tid, [older, first, second], () => null, true);
  assert.deepEqual([older.id, first.id, second.id], ['rollout-5', 'terminal-y1', 'terminal-y2']);
});
