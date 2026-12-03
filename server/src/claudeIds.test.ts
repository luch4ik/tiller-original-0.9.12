/**
 * A Tiller-owned Claude thread duplicated its tail on the re-read after a helm restart: the live
 * engine numbered its rows per process (`-i<n>`), a hydration numbered them by position (`-h<n>`),
 * so none of the rows a client held matched (dupes lane, 2026-10-24). Both now name a row by the
 * transcript's own identifiers. The stream-json the engine consumed, persisted the way Claude Code
 * persists it (one entry per content block, linked by uuid), hydrates to the very same ids.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeEngine, nextBlockIndex, transcriptIds } from './claude.js';
import { InlineMediaStore, inlineMediaStore } from './inlineMedia.js';

inlineMediaStore(new InlineMediaStore({ dir: null }));

function png(seed: number): Buffer {
  const head = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  return Buffer.concat([head, Buffer.alloc(1300, seed), Buffer.from('0000000049454e44ae426082', 'hex')]);
}
const imageBlock = (bytes: Buffer) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } });

test('a re-read after a helm restart names every row the live engine streamed by the same id', async () => {
  const { hydrateSession } = await import('./sessions.js');
  const home = mkdtempSync(join(tmpdir(), 'tiller-claude-ids-'));
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const projectDir = join(home, '.claude', 'projects', '-tmp-ids');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  try {
    // ---- the live engine, fed what `claude -p --output-format stream-json --include-partial-messages` prints
    const engine = new ClaudeEngine(null);
    const live: string[] = [];
    engine.on('notification', ({ method, params }: { method: string; params: any }) => {
      if ((method === 'item/started' || method === 'item/completed') && !live.includes(params.item.id)) live.push(params.item.id);
    });
    const { id: tid } = engine.startThread({ cwd: null });
    const sid = tid.slice('claude-'.length);
    const thread = (engine as any).threads.get(tid);
    const writes: any[] = [];
    thread.proc = {
      killed: false, exitCode: null, signalCode: null,
      stdin: { destroyed: false, writableEnded: false, write: (line: string) => { writes.push(JSON.parse(line)); return true; }, end: () => {} },
      kill: () => true,
    };
    const event = (value: Record<string, unknown>) => (engine as any).onEvent(thread, { session_id: sid, parent_tool_use_id: null, ...value });
    const stream = (ev: Record<string, unknown>) => event({ type: 'stream_event', event: ev, uuid: randomUUID() });
    const entry = { e1: randomUUID(), e2: randomUUID(), e3: randomUUID(), e4: randomUUID(), queued: randomUUID(), e6: randomUUID() };
    const shot = join(home, 'shot.png');
    writeFileSync(shot, png(7));

    engine.startTurn(tid, 'look at the screenshot', [], 'm1-1729');
    const prompt = writes.at(-1);
    assert.match(String(prompt.uuid), /^[0-9a-f-]{36}$/, 'the prompt goes out stamped with the uuid its entry will carry');

    stream({ type: 'message_start', message: { id: 'msg_01A', type: 'message', role: 'assistant', content: [] } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me look.' } });
    stream({ type: 'content_block_stop', index: 0 });
    const thinking = { type: 'thinking', thinking: 'Let me look.', signature: 'sig' };
    event({ type: 'assistant', uuid: entry.e1, message: { id: 'msg_01A', role: 'assistant', content: [thinking] } });
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading it.' } });
    stream({ type: 'content_block_stop', index: 1 });
    const reading = { type: 'text', text: 'Reading it.' };
    event({ type: 'assistant', uuid: entry.e2, message: { id: 'msg_01A', role: 'assistant', content: [reading] } });
    stream({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_01R', name: 'Read', input: {} } });
    stream({ type: 'content_block_stop', index: 2 });
    const read = { type: 'tool_use', id: 'toolu_01R', name: 'Read', input: { file_path: shot } };
    event({ type: 'assistant', uuid: entry.e3, message: { id: 'msg_01A', role: 'assistant', content: [read] } });
    const result = { type: 'tool_result', tool_use_id: 'toolu_01R', content: [imageBlock(png(7))] };
    event({ type: 'user', uuid: entry.e4, message: { role: 'user', content: [result] } });
    // A correction typed mid-turn, absorbed at that tool boundary; then a reply that never streamed.
    const steerId = randomUUID();
    engine.steer(tid, 'and check the logs', steerId);
    assert.equal(writes.at(-1).uuid, steerId);
    const clear = { type: 'text', text: 'All clear.' };
    event({ type: 'assistant', uuid: entry.e6, message: { id: 'msg_01B', role: 'assistant', content: [clear] } });
    event({ type: 'result', subtype: 'success', queued_turn_count: 0 });
    assert.equal(engine.isRunning(tid), false);

    // ---- what Claude Code persisted for the same turn
    let parent: string | null = null;
    const file = join(projectDir, `${sid}.jsonl`);
    writeFileSync(file, '');
    const persist = (row: Record<string, unknown>) => {
      appendFileSync(file, JSON.stringify({ parentUuid: parent, isSidechain: false, sessionId: sid, cwd: '/tmp', timestamp: new Date().toISOString(), ...row }) + '\n');
      parent = String(row.uuid);
    };
    persist({ type: 'user', uuid: prompt.uuid, message: prompt.message });
    persist({ type: 'assistant', uuid: entry.e1, message: { id: 'msg_01A', role: 'assistant', model: 'm', content: [thinking] } });
    persist({ type: 'assistant', uuid: entry.e2, message: { id: 'msg_01A', role: 'assistant', model: 'm', content: [reading] } });
    persist({ type: 'assistant', uuid: entry.e3, message: { id: 'msg_01A', role: 'assistant', model: 'm', content: [read] } });
    persist({ type: 'user', uuid: entry.e4, message: { role: 'user', content: [result] } });
    persist({ type: 'attachment', uuid: entry.queued, attachment: { type: 'queued_command', prompt: 'and check the logs', source_uuid: steerId } });
    persist({ type: 'assistant', uuid: entry.e6, message: { id: 'msg_01B', role: 'assistant', model: 'm', content: [clear] } });

    // ---- the helm restarted: a fresh engine knows nothing, the transcript is re-read
    const disk = await hydrateSession(tid, sid);
    const hydrated = (disk!.items as any[]).map((item) => item.id);
    assert.deepEqual(hydrated, live, 'every row lands on the id the clients hold — no second tail');
    assert.deepEqual(live, [
      transcriptIds.prompt(tid, prompt.uuid),
      transcriptIds.block(tid, 'msg_01A', 0),
      transcriptIds.block(tid, 'msg_01A', 1),
      transcriptIds.tool(tid, 'toolu_01R'),
      transcriptIds.toolImage(tid, 'toolu_01R', 0),
      transcriptIds.prompt(tid, steerId),
      transcriptIds.block(tid, 'msg_01B', 0),
    ]);
    const fresh = new ClaudeEngine(null);
    fresh.primeThread(tid, { items: disk!.items, cwd: disk!.cwd, name: disk!.title });
    assert.deepEqual((fresh.resumeThread(tid).turns as any[]).flatMap((turn) => turn.items).map((item) => item.id), live,
      'the resume a reconnecting client reads after the restart');
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
    rmSync(home, { recursive: true, force: true });
  }
});

test('rows with no transcript twin never reuse an earlier process\'s ids', () => {
  const ids = (engine: ClaudeEngine) => {
    const seen: string[] = [];
    engine.on('notification', ({ method, params }: { method: string; params: any }) => { if (method === 'item/completed') seen.push(params.item.id); });
    const { id } = engine.startThread({ cwd: null });
    const thread = (engine as any).threads.get(id);
    (engine as any).onEvent(thread, { type: 'system', subtype: 'compact_boundary' });
    (engine as any).onEvent(thread, { type: 'system', subtype: 'informational', level: 'warning', content: 'heads up', uuid: 'abcd1234-0000-4000-8000-000000000001' });
    return { id, seen };
  };
  const first = ids(new ClaudeEngine(null));
  assert.equal(first.seen[1], transcriptIds.system(first.id, 'abcd1234-0000-4000-8000-000000000001'), 'a system line is named by its own uuid');
  assert.match(first.seen[0], new RegExp(`^${first.id}-i[0-9a-f]{8}-1$`), 'numbered rows carry the boot tag');
});

test('identifier ids are bounded, safe, and fall back when an identifier is missing', () => {
  assert.equal(transcriptIds.prompt('claude-x', 'a/b c'), 'claude-x-u-abc');
  assert.equal(transcriptIds.prompt('claude-x', ''), null);
  assert.equal(transcriptIds.prompt('claude-x', undefined), null);
  assert.equal(transcriptIds.block('claude-x', 'msg_1', -1), null);
  assert.equal(transcriptIds.tool('claude-x', 'x'.repeat(500))!.length, 'claude-x-t-'.length + 80);
  const counts = new Map<string, number>();
  assert.deepEqual([nextBlockIndex(counts, 'a'), nextBlockIndex(counts, 'a'), nextBlockIndex(counts, 'b'), nextBlockIndex(counts, 'a')], [0, 1, 0, 2]);
  for (let i = 0; i < 400; i++) nextBlockIndex(counts, `m${i}`);
  assert.ok(counts.size <= 256);
});
