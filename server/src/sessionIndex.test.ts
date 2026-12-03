import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import { SessionIndex, readLiteTranscript, sessionListingFromLite } from './sessionIndex.js';
import { listingEventMatters } from './sessions.js';

const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const line = (row: unknown) => JSON.stringify(row) + '\n';
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({ type: 'user', message: { role: 'user', content }, uuid: `u-${Math.random()}`, ...extra });
const assistant = (text: string) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

/** Transcripts that exercise every field of the SDK's lite listing. */
function writeFixtureStore(projects: string): void {
  const a = join(projects, '-home-me-app');
  const b = join(projects, '-home-me-other');
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  writeFileSync(join(a, `${uuid(1)}.jsonl`),
    user('Fix the login form', { timestamp: '2026-10-01T09:00:00.000Z', cwd: '/home/me/app', gitBranch: 'main' }) + assistant('Done.'));
  writeFileSync(join(a, `${uuid(2)}.jsonl`),
    user('first ask', { cwd: '/home/me/app' }) + line({ type: 'custom-title', customTitle: 'Renamed by hand', sessionId: uuid(2) })
    + line({ type: 'summary', summary: 'An older summary' }));
  // A title kept only in the sidecar, with control characters to sanitise.
  writeFileSync(join(a, `${uuid(3)}.jsonl`), user('sidecar session', { cwd: '/home/me/app' }));
  mkdirSync(join(a, uuid(3)), { recursive: true });
  writeFileSync(join(a, uuid(3), 'custom-title.json'), JSON.stringify({ customTitle: '  Side\u0007car\ttitle  ' }));
  // Slash command only: the command name is the fallback prompt.
  writeFileSync(join(a, `${uuid(4)}.jsonl`), user('<command-name>/compact</command-name>\n<command-args></command-args>'));
  // Synthetic and meta rows are skipped; a bash-input prompt is shown with "!".
  writeFileSync(join(a, `${uuid(5)}.jsonl`),
    user('<system-reminder>ignore me</system-reminder>') + user('meta row', { isMeta: true })
    + user([{ type: 'tool_result', tool_use_id: 't', content: 'out' }]) + user('[Request interrupted by user]')
    + user('<bash-input>ls -la</bash-input>'));
  // A long prompt is cut to 200 characters with an ellipsis; spaced JSON spelling of fields.
  writeFileSync(join(a, `${uuid(6)}.jsonl`), user('x'.repeat(260) + ' tail') + '{"type": "summary", "lastPrompt": "spaced \\"quoted\\" prompt"}\n');
  // A sidechain is not a session of its own.
  writeFileSync(join(a, `${uuid(7)}.jsonl`), line({ type: 'user', isSidechain: true, message: { role: 'user', content: 'side' } }));
  // Only a pasted screenshot, no words: named "Image" rather than dropped.
  writeFileSync(join(a, `${uuid(13)}.jsonl`),
    user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }], { cwd: '/home/me/app' }));
  // Relocated cwd, an aiTitle and a tag, in a file bigger than one 64 KB window.
  const filler = assistant('y'.repeat(70_000));
  writeFileSync(join(b, `${uuid(8)}.jsonl`),
    user('relocate me', { cwd: '/old/place', gitBranch: 'feature' }) + filler
    + line({ type: 'relocated', relocatedCwd: '/new/place' }) + line({ type: 'ai-title', aiTitle: 'Moved project work' })
    + line({ type: 'tag', tag: 'urgent', sessionId: uuid(8) }) + line({ type: 'x', gitBranch: 'release' }));
  // Not listed: an empty transcript, a name that is not a session id, a nested subagent transcript.
  writeFileSync(join(b, `${uuid(9)}.jsonl`), '');
  writeFileSync(join(b, 'notes.jsonl'), user('not a session'));
  mkdirSync(join(b, uuid(10), 'subagents'), { recursive: true });
  writeFileSync(join(b, uuid(10), 'subagents', 'agent-1.jsonl'), user('subagent'));
  // A dangling wrapper link is skipped, a live one is followed.
  symlinkSync(join(projects, 'missing.jsonl'), join(b, `${uuid(11)}.jsonl`));
  const elsewhere = join(projects, '..', 'wrapper-home');
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, `${uuid(12)}.jsonl`), user('lives in a wrapper home', { cwd: '/home/me/w' }));
  symlinkSync(join(elsewhere, `${uuid(12)}.jsonl`), join(b, `${uuid(12)}.jsonl`));
}

test('the index lists exactly what the SDK lists, field for field', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tiller-index-parity-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  try {
    const projects = join(home, 'projects');
    writeFixtureStore(projects);
    process.env.CLAUDE_CONFIG_DIR = home;
    const sdk = await listSessions();
    const ours = await new SessionIndex(projects).refresh();
    // Since SDK 0.3.28x `listSessions` no longer follows a transcript that is a
    // symlink; the index still does on purpose (wrapper homes link their
    // transcripts into the main home, and `getSessionMessages` still reads
    // through the link), so that one row is ours alone.
    const linked = uuid(12);
    assert.ok(sdk.length >= 7, `fixture produced ${sdk.length} SDK rows`);
    assert.deepEqual(ours.filter((row) => row.sessionId !== linked), sdk.filter((row) => row.sessionId !== linked));
    assert.equal(ours.find((row) => row.sessionId === linked)?.summary, 'lives in a wrapper home');
    const titles = Object.fromEntries(ours.map((row) => [row.sessionId, row.summary]));
    assert.equal(titles[uuid(3)], 'Side car title');
    assert.equal(titles[uuid(4)], '/compact');
    assert.equal(titles[uuid(5)], '! ls -la');
    assert.equal(titles[uuid(13)], 'Image');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a refresh over 2,000 transcripts with one changed file reads only that one, eight at a time', async () => {
  const projects = mkdtempSync(join(tmpdir(), 'tiller-index-scale-'));
  try {
    for (let d = 0; d < 40; d++) {
      const dir = join(projects, `-home-me-p${d}`);
      mkdirSync(dir);
      for (let f = 0; f < 50; f++) writeFileSync(join(dir, `${uuid(d * 50 + f + 1)}.jsonl`), user(`task ${d}/${f}`));
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const readFiles: string[] = [];
    const index = new SessionIndex(projects, {
      fs: {
        readLite: async (file) => {
          readFiles.push(file);
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await new Promise((resolve) => setImmediate(resolve));
            return await readLiteTranscript(file);
          } finally { inFlight--; }
        },
      },
    });
    const first = await index.refresh();
    assert.equal(first.length, 2000);
    assert.equal(readFiles.length, 2000, 'the first refresh reads everything once');
    assert.ok(maxInFlight <= 8, `at most 8 reads in flight (saw ${maxInFlight})`);
    assert.ok(index.lastRefresh().maxInFlight <= 8);

    readFiles.length = 0;
    maxInFlight = 0;
    const changed = join(projects, '-home-me-p7', `${uuid(7 * 50 + 3)}.jsonl`);
    const appended = assistant('a new reply') + user('and a newer prompt');
    appendFileSync(changed, appended);
    const second = await index.refresh();
    assert.deepEqual(readFiles, [changed], 'only the file whose size/mtime moved is read again');
    assert.equal(second.length, 2000);
    assert.equal(second[0].sessionId, uuid(7 * 50 + 3), 'the touched session sorts first');
    const before = first.find((row) => row.sessionId === uuid(7 * 50 + 3))!;
    assert.equal(second[0].fileSize, before.fileSize! + Buffer.byteLength(appended));

    readFiles.length = 0;
    assert.equal((await index.refresh()).length, 2000);
    assert.deepEqual(readFiles, [], 'nothing moved, nothing read');

    // A removed transcript leaves; a new one is the only read.
    unlinkSync(join(projects, '-home-me-p0', `${uuid(1)}.jsonl`));
    writeFileSync(join(projects, '-home-me-p0', `${uuid(5000)}.jsonl`), user('brand new'));
    const third = await index.refresh();
    assert.deepEqual(readFiles, [join(projects, '-home-me-p0', `${uuid(5000)}.jsonl`)]);
    assert.equal(third.length, 2000);
    assert.equal(third.some((row) => row.sessionId === uuid(1)), false);
  } finally {
    rmSync(projects, { recursive: true, force: true });
  }
});

test('the lite parse treats an unterminated value as absent rather than reading past it', () => {
  const lite = { head: '{"type":"user","message":{"role":"user","content":"hi"},"cwd":"/a', tail: '', size: 10, mtimeMs: 1, lastModified: 1 };
  const row = sessionListingFromLite(uuid(1), { ...lite, tail: lite.head });
  assert.equal(row, null, 'a torn only line has no prompt to show');
});

test('only top-level transcript changes move the listing; subagent and tool-result churn does not', () => {
  assert.equal(listingEventMatters('-home-me/0000-x.jsonl'), true);
  assert.equal(listingEventMatters('0000-x.jsonl'), true);
  assert.equal(listingEventMatters(null), true, 'an event without a name may be anything');
  assert.equal(listingEventMatters('-home-me/abcd/subagents/agent-1.jsonl'), false);
  assert.equal(listingEventMatters('-home-me/abcd/tool-results/toolu_1.txt'), false);
  assert.equal(listingEventMatters('-home-me/abcd/tool-results/x.jsonl'), false);
  assert.equal(listingEventMatters('-home-me/.tmp-123'), false);
});
