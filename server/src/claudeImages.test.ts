/**
 * "If the agent reads an image, show it": a Claude `Read` of a screenshot, a
 * PDF's pages, an MCP screenshot and an image pasted into the prompt all reach
 * the transcript as media — live, from a hydrated transcript, and from a tail.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeEngine, settleInlineImages, toolItemFor, toolResultImages, userImagePart } from './claude.js';
import { InlineMediaStore, inlineMediaStore, isInlineMediaPath } from './inlineMedia.js';

inlineMediaStore(new InlineMediaStore({ dir: null }));

function png(seed: number): Buffer {
  const head = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  return Buffer.concat([head, Buffer.alloc(1300, seed), Buffer.from('0000000049454e44ae426082', 'hex')]);
}
const imageBlock = (bytes: Buffer, media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data: bytes.toString('base64') } });

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-images-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a Read of a screenshot shows the file itself while it is still the one the agent saw', () => {
  const { dir, done } = scratch();
  try {
    const file = join(dir, 'capture 01.png');
    writeFileSync(file, png(1));
    const meta = toolItemFor('t-1', 'Read', { file_path: file });
    let n = 0;
    const [row] = settleInlineImages(toolResultImages([imageBlock(png(1))], meta, Date.now(), () => `img-${++n}`));
    assert.deepEqual(row, { type: 'imageView', id: 'img-1', path: file, width: 1, height: 1 });

    // Rewritten after the read (a capture loop's latest.png): the transcript's own bytes win.
    const later = new Date(Date.now() + 120_000);
    utimesSync(file, later, later);
    const [stale] = settleInlineImages(toolResultImages([imageBlock(png(1))], meta, Date.now(), () => 'img-2'));
    assert.ok(isInlineMediaPath(stale.path), String(stale.path));
    assert.match(String(stale.path), /\/capture_01\.png$/);
    assert.equal(stale.sourcePath, file);
    assert.deepEqual(inlineMediaStore().read(String(stale.path))!.bytes, png(1));

    // Gone entirely (/tmp after a reboot): still shown, from the transcript.
    const goneMeta = toolItemFor('t-2', 'Read', { file_path: join(dir, 'gone.png') });
    const [gone] = settleInlineImages(toolResultImages([imageBlock(png(2))], goneMeta, Date.now(), () => 'img-3'));
    assert.ok(isInlineMediaPath(gone.path));
  } finally { done(); }
});

test('a heavy original keeps its path for opening and gets the light transcript copy to draw', () => {
  const { dir, done } = scratch();
  try {
    const big = join(dir, 'capture.png');
    writeFileSync(big, Buffer.concat([png(80), Buffer.alloc(1_600_000, 1)]));
    const small = join(dir, 'icon.png');
    writeFileSync(small, png(81));
    const [heavy] = settleInlineImages(toolResultImages([imageBlock(png(80))], toolItemFor('t-5', 'Read', { file_path: big }), Date.now(), () => 'h-1'));
    assert.equal(heavy.path, big);
    assert.ok(isInlineMediaPath(heavy.preview), String(heavy.preview));
    const [light] = settleInlineImages(toolResultImages([imageBlock(png(81))], toolItemFor('t-6', 'Read', { file_path: small }), Date.now(), () => 'h-2'));
    assert.equal(light.path, small);
    assert.equal(light.preview, undefined, 'a light original is drawn as is');
  } finally { done(); }
});

test('a PDF read shows its first pages; MCP screenshots and bad bytes are handled', () => {
  const pdf = toolItemFor('t-3', 'Read', { file_path: '/home/example/docs/report.pdf' });
  let n = 0;
  const pages = settleInlineImages(toolResultImages(
    [{ type: 'text', text: 'PDF pages extracted: 8 page(s)' }, ...[1, 2, 3, 4, 5, 6, 7, 8].map((seed) => imageBlock(png(seed + 10), 'image/jpeg'))],
    pdf, Date.now(), () => `p-${++n}`));
  assert.equal(pages.length, 6, 'capped');
  assert.match(String(pages[0].path), /\/report-1\.png$/, 'named after the document; the bytes decide the extension');
  assert.equal(pages[0].sourcePath, undefined, 'a page is not the PDF file');

  const mcp = toolItemFor('t-4', 'mcp__chrome-devtools__take_screenshot', {});
  const [shot] = settleInlineImages(toolResultImages([{ type: 'image', data: png(30).toString('base64'), mimeType: 'image/png' }], mcp, null, () => 's-1'));
  assert.match(String(shot.path), /\/take_screenshot\.png$/);

  const junk = toolResultImages([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('<svg onload=alert(1)>').toString('base64') } }], mcp, null, () => 'j-1');
  assert.deepEqual(settleInlineImages(junk), [], 'not an image: no row');
  assert.deepEqual(toolResultImages('plain text result', mcp, null, () => 'x'), []);
});

test('a pasted image becomes a localImage part; a message of nothing but junk is dropped', () => {
  const part = userImagePart(imageBlock(png(40)), 0, null)!;
  const [message] = settleInlineImages([{ type: 'userMessage', id: 'u', content: [{ type: 'text', text: '[Image #1] fix this' }, part] }]);
  const parts = message.content as any[];
  assert.equal(parts[1].type, 'localImage');
  assert.match(parts[1].path, /^\/tiller-inline\/[a-f0-9]{40}\/pasted-image-1\.png$/);
  const junk = userImagePart({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAAAAAAAAAAAAAAAAAAAAAA' } }, 0, null)!;
  assert.deepEqual(settleInlineImages([{ type: 'userMessage', id: 'v', content: [junk] }]), []);
});

test('the live engine shows the image a Read returned, right after the step', () => {
  const { dir, done } = scratch();
  try {
    const file = join(dir, 'shot.png');
    writeFileSync(file, png(50));
    const engine = new ClaudeEngine(null);
    const notes: any[] = [];
    engine.on('notification', (note: any) => notes.push(note));
    const { id } = engine.startThread({ cwd: null });
    const thread = (engine as any).threads.get(id);
    thread.proc = {
      killed: false, exitCode: null, signalCode: null,
      stdin: { destroyed: false, writableEnded: false, write: () => true, end: () => {} },
      kill: () => true,
    };
    engine.startTurn(id, 'look at the screenshot');
    const event = (value: unknown) => (engine as any).onEvent(thread, value);
    event({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: file } }] } });
    event({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [imageBlock(png(50))] }] } });
    const completed = notes.filter((note) => note.method === 'item/completed').map((note) => note.params.item);
    const tool = completed.find((item) => item.type === 'mcpToolCall');
    const image = completed.find((item) => item.type === 'imageView');
    assert.ok(tool && image);
    assert.equal(image.path, file);
    assert.ok(completed.indexOf(image) > completed.indexOf(tool));
    assert.ok(!JSON.stringify(notes).includes(png(50).toString('base64').slice(0, 80)), 'no base64 on the stream');
  } finally { done(); }
});

/** A transcript writer shaped like Claude Code's (linked uuids, one block per row). */
function transcript(file: string, sessionId: string) {
  let last: string | null = null;
  let n = 0;
  writeFileSync(file, '');
  return (type: 'user' | 'assistant', content: unknown) => {
    const uuid = `${sessionId.slice(0, 8)}-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    appendFileSync(file, JSON.stringify({
      parentUuid: last, isSidechain: false, type, uuid, sessionId, cwd: '/tmp', timestamp: new Date().toISOString(),
      message: type === 'user' ? { role: 'user', content } : { role: 'assistant', model: 'm', content },
    }) + '\n');
    last = uuid;
  };
}

test('a hydrated transcript and its live tail carry pasted and read images as media paths', async () => {
  const { hydrateSession, watchSession, pollWatchNow, stopWatch } = await import('./sessions.js');
  const home = mkdtempSync(join(tmpdir(), 'tiller-claude-home-'));
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const projectDir = join(home, '.claude', 'projects', '-tmp-images');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  const sid = '0d0d0d0d-1111-4111-8111-111111111111';
  const tid = `claude-${sid}`;
  try {
    const file = join(home, 'screens', 'frame.png');
    mkdirSync(join(home, 'screens'));
    writeFileSync(file, png(60));
    const write = transcript(join(projectDir, `${sid}.jsonl`), sid);
    write('user', [{ type: 'text', text: '[Image #1] what is wrong here?' }, imageBlock(png(61))]);
    write('assistant', [{ type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: file } }]);
    write('user', [{ type: 'tool_result', tool_use_id: 'toolu_a', content: [imageBlock(png(60))] }]);
    write('assistant', [{ type: 'text', text: 'The frame is black.' }]);
    const disk = await hydrateSession(tid, sid);
    const items = disk!.items as any[];
    assert.deepEqual(items.map((item) => item.type), ['userMessage', 'mcpToolCall', 'imageView', 'agentMessage']);
    assert.equal(items[0].content[0].text, '[Image #1] what is wrong here?');
    assert.ok(isInlineMediaPath(items[0].content[1].path));
    assert.equal(items[2].path, file);
    assert.ok(!JSON.stringify(items).includes(png(61).toString('base64').slice(0, 80)));

    const emitted: any[] = [];
    watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit: (_m: string, p: any) => { if (p?.item) emitted.push(p.item); }, deps: { isLive: async () => true } });
    write('assistant', [{ type: 'tool_use', id: 'toolu_b', name: 'mcp__browser__screenshot', input: {} }]);
    write('user', [{ type: 'tool_result', tool_use_id: 'toolu_b', content: [{ type: 'image', data: png(62).toString('base64'), mimeType: 'image/png' }] }]);
    await pollWatchNow(tid);
    const live = emitted.find((item) => item.type === 'imageView');
    assert.ok(live && isInlineMediaPath(live.path), JSON.stringify(emitted.map((item) => item.type)));
  } finally {
    stopWatch(tid, { forget: true });
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
    rmSync(home, { recursive: true, force: true });
  }
});

test('isMeta rows (image size notes, peer and coordinator messages) never become bubbles, live or re-read, and ids agree', async () => {
  const { hydrateSession, watchSession, pollWatchNow, stopWatch } = await import('./sessions.js');
  const home = mkdtempSync(join(tmpdir(), 'tiller-claude-meta-'));
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const projectDir = join(home, '.claude', 'projects', '-tmp-meta');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  const sid = '0f0f0f0f-1111-4111-8111-111111111111';
  const tid = `claude-${sid}`;
  const file = join(projectDir, `${sid}.jsonl`);
  let last: string | null = null;
  let n = 0;
  const row = (type: 'user' | 'assistant', content: unknown, extra: Record<string, unknown> = {}) => {
    const uuid = `${sid.slice(0, 8)}-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    appendFileSync(file, JSON.stringify({ parentUuid: last, isSidechain: false, type, uuid, sessionId: sid, cwd: '/tmp', timestamp: new Date().toISOString(),
      message: { role: type, ...(type === 'assistant' ? { model: 'm' } : {}), content }, ...extra }) + '\n');
    last = uuid;
  };
  const turn = (tag: string) => {
    row('user', `look at ${tag}`);
    row('assistant', [{ type: 'tool_use', id: `toolu_${tag}`, name: 'Read', input: { file_path: `/tmp/missing-${tag}.png` } }]);
    row('user', [{ type: 'tool_result', tool_use_id: `toolu_${tag}`, content: [imageBlock(png(70 + n))] }]);
    row('user', '[Image: original 3000x800, displayed at 2000x533. Multiply coordinates by 1.50 to map to original image.]', { isMeta: true });
    row('user', 'Another Claude session sent a message:\n<agent-message from="abc">done</agent-message>', { isMeta: true, origin: { kind: 'peer' } });
    row('user', 'The coordinator sent a message while you were working:\nkeep going', { isMeta: true, origin: { kind: 'coordinator' } });
    row('user', [{ type: 'text', text: 'Base directory for this skill: /x' }], { isMeta: true, sourceToolUseID: `toolu_${tag}` });
    row('assistant', [{ type: 'text', text: `${tag} looks fine` }]);
  };
  try {
    writeFileSync(file, '');
    turn('one');
    const emitted: any[] = [];
    await hydrateSession(tid, sid);
    watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit: (_m: string, p: any) => { if (p?.item) emitted.push(p.item); }, deps: { isLive: async () => true } });
    turn('two');
    await pollWatchNow(tid);
    stopWatch(tid, { forget: true });
    // A tool row is emitted at open and again at close: one row.
    const live = emitted.filter((item, index) => emitted.findIndex((other) => other.id === item.id) === index);
    // The image note is hidden; the peer's message (kept by Agent SDK hydration too) is a note, not a bubble.
    assert.deepEqual(live.map((item) => item.type), ['userMessage', 'mcpToolCall', 'imageView', 'tiller/sys', 'agentMessage']);
    assert.deepEqual(live[3], { type: 'tiller/sys', id: live[3].id, kind: 'note', status: 'note', label: 'From another session', text: 'done' });
    assert.ok(!emitted.some((item) => item.type === 'userMessage' && /Image: original|Another Claude session/.test(JSON.stringify(item))));
    const reread = (await hydrateSession(tid, sid))!.items as any[];
    assert.ok(!reread.some((item) => item.type === 'userMessage' && /Image: original|Another Claude session/.test(JSON.stringify(item))));
    const tail = reread.slice(-5);
    assert.deepEqual(tail.map((item) => item.id), live.map((item) => item.id), 'the live tail and a re-read name the same rows');
    assert.deepEqual(tail.map((item) => item.type), live.map((item) => item.type));
    assert.equal(tail.find((item) => item.type === 'imageView').width, 1);
  } finally {
    stopWatch(tid, { forget: true });
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
    rmSync(home, { recursive: true, force: true });
  }
});
