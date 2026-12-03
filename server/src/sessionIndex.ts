/**
 * An incremental index of one Claude config home's transcripts — the listing
 * the Agent SDK's `listSessions()` returns, without re-reading every file.
 *
 * `listSessions()` opens every transcript at once (`Promise.all`, 64 KB head
 * plus 64 KB tail each): on 2026-10-10 that was ~1,350 files and 1,348 open
 * fds, 8–39 s of a saturated libuv pool per scan, once a minute, and every
 * inventory build that overlapped a scan waited for it (p50 37.5 s). A
 * refresh here is a readdir of each project directory and one stat per file;
 * only files whose size or mtime moved are read again, at most `concurrency`
 * at a time.
 *
 * The per-file read and parse mirror the SDK's own lite reader (head/tail
 * scan for title, first prompt, cwd, branch, tag, creation time; the
 * `custom-title.json` sidecar when the tail names no title), so rows keep the
 * SDK's shape and meaning. `sessionIndex.test.ts` holds the parity check
 * against the installed SDK on fixture transcripts.
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** The SDK's `SDKSessionInfo`, which every reader of the listing consumes. */
export type SessionListing = {
  sessionId: string;
  summary: string;
  lastModified: number;
  fileSize?: number;
  customTitle?: string;
  firstPrompt?: string;
  gitBranch?: string;
  cwd?: string;
  tag?: string;
  createdAt?: number;
};

/** The first and last 64 KB of a transcript (the same text when it is smaller). */
export type LiteTranscript = { head: string; tail: string; size: number; mtimeMs: number; lastModified: number };

export type SessionIndexFs = {
  /** Directory entries with their types (symlinked project directories are skipped, as the SDK does). */
  readdir: (dir: string) => Promise<Array<{ name: string; isDirectory(): boolean }>>;
  /** Plain names in one project directory. */
  names: (dir: string) => Promise<string[]>;
  /** Follows symlinks: wrapper homes link their transcripts into the main home. */
  stat: (file: string) => Promise<{ size: number; mtimeMs: number }>;
  readLite: (file: string) => Promise<LiteTranscript | null>;
  /** `<project dir>/<sessionId>/custom-title.json`, consulted when the tail names no title. */
  readSidecarTitle: (file: string, sessionId: string) => Promise<string | undefined>;
};

const LITE_BYTES = 65_536;
const SESSION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export async function readLiteTranscript(file: string): Promise<LiteTranscript | null> {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    const buffer = Buffer.allocUnsafe(LITE_BYTES);
    const first = await handle.read(buffer, 0, LITE_BYTES, 0);
    if (first.bytesRead === 0) return null;
    const head = buffer.toString('utf8', 0, first.bytesRead);
    let tail = head;
    const tailStart = Math.max(0, info.size - LITE_BYTES);
    if (tailStart > 0) {
      const last = await handle.read(buffer, 0, LITE_BYTES, tailStart);
      tail = buffer.toString('utf8', 0, last.bytesRead);
    }
    return { head, tail, size: info.size, mtimeMs: info.mtimeMs, lastModified: info.mtime.getTime() };
  } finally {
    await handle.close();
  }
}

function sanitizeTitle(value: string): string {
  const flattened = value.trim().replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ');
  return [...flattened.replace(/[\x00-\x1f\x7f-\x9f]/g, '')].slice(0, 200).join('').trim();
}

export async function readSidecarTitle(file: string, sessionId: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(dirname(file), sessionId, 'custom-title.json'), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.customTitle === 'string' ? sanitizeTitle(parsed.customTitle) || undefined : undefined;
  } catch {
    return undefined;
  }
}

const defaultFs: SessionIndexFs = {
  readdir: (dir) => readdir(dir, { withFileTypes: true }),
  names: (dir) => readdir(dir),
  stat: (file) => stat(file),
  readLite: readLiteTranscript,
  readSidecarTitle,
};

// --------------------------------------------------------- the lite parse

function unescapeJsonString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

const spellings = (key: string) => [`"${key}":"`, `"${key}": "`];

/** The first `"key":"value"` in raw JSONL text (compact spelling first). */
function firstString(text: string, key: string): string | undefined {
  for (const pattern of spellings(key)) {
    const at = text.indexOf(pattern);
    if (at < 0) continue;
    const start = at + pattern.length;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '\\') { i++; continue; }
      if (text[i] === '"') return unescapeJsonString(text.slice(start, i));
    }
  }
  return undefined;
}

/** The last `"key":"value"` in raw JSONL text, either spelling. */
function lastString(text: string, key: string): string | undefined {
  let value: string | undefined;
  let valueAt = -1;
  for (const pattern of spellings(key)) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(pattern, from);
      if (at < 0) break;
      const start = at + pattern.length;
      let i = start;
      for (; i < text.length; i++) {
        if (text[i] === '\\') { i++; continue; }
        if (text[i] === '"') {
          if (at > valueAt) { value = unescapeJsonString(text.slice(start, i)); valueAt = at; }
          break;
        }
      }
      from = i + 1;
    }
  }
  return value;
}

/** A string field of the newest whole line of one entry type (`relocated` → `relocatedCwd`). */
function lastTypedField(text: string, type: string, field: string): string | undefined {
  const typeMark = `"type":"${type}"`;
  const fieldMark = `"${field}":`;
  let end = text.length;
  while (end > 0) {
    const start = text.lastIndexOf('\n', end - 1);
    const line = text.slice(start + 1, end);
    end = start;
    if (line.includes(typeMark) && line.includes(fieldMark)) {
      try {
        const row = JSON.parse(line);
        if (row && typeof row === 'object' && row.type === type && typeof row[field] === 'string') return row[field];
      } catch { /* a torn line */ }
    }
    if (start < 0) break;
  }
  return undefined;
}

const COMMAND_NAME = /<command-name>(.*?)<\/command-name>/;
const BASH_INPUT = /<bash-input>([\s\S]*?)<\/bash-input>/;
const SYNTHETIC_PROMPT = /^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/;

function truncateUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(max - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function promptOf(entry: any, state: { commandFallback: string }): string | undefined {
  if (entry?.type !== 'user' || entry.isMeta === true || entry.isCompactSummary === true) return undefined;
  const message = entry.message;
  if (!message) return undefined;
  const texts: string[] = [];
  if (typeof message.content === 'string') texts.push(message.content);
  else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'tool_result') return undefined;
      if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    }
  }
  for (const raw of texts) {
    let text = raw.replaceAll('\n', ' ').trim();
    if (!text) continue;
    const command = COMMAND_NAME.exec(text);
    if (command) {
      if (!state.commandFallback) state.commandFallback = command[1];
      continue;
    }
    const bash = BASH_INPUT.exec(text);
    if (bash) return `! ${bash[1].trim()}`;
    if (SYNTHETIC_PROMPT.test(text)) continue;
    if (text.length > 200) text = truncateUnits(text, 200).trim() + '…';
    return text;
  }
  return undefined;
}

/** The first real human prompt in the head (a slash command's name when that is all there is). */
function firstPrompt(head: string): string {
  const state = { commandFallback: '' };
  let at = 0;
  while (at < head.length) {
    const nl = head.indexOf('\n', at);
    const line = nl >= 0 ? head.slice(at, nl) : head.slice(at);
    at = nl >= 0 ? nl + 1 : head.length;
    if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) continue;
    if (line.includes('"tool_result"')) continue;
    if (line.includes('"isMeta":true') || line.includes('"isMeta": true')) continue;
    if (line.includes('"isCompactSummary":true') || line.includes('"isCompactSummary": true')) continue;
    try {
      const prompt = promptOf(JSON.parse(line), state);
      if (prompt !== undefined) return prompt;
    } catch { /* a torn last line of the head */ }
  }
  return state.commandFallback;
}

/**
 * "Image" / "Document" when the first prompt is only an attachment (a pasted
 * screenshot with no words): the SDK's last-resort name since 0.3.28x, which
 * keeps such a session in the listing instead of dropping it as nameless.
 */
function attachmentPrompt(head: string): string {
  let at = 0;
  while (at < head.length) {
    const nl = head.indexOf('\n', at);
    const line = nl >= 0 ? head.slice(at, nl) : head.slice(at);
    at = nl >= 0 ? nl + 1 : head.length;
    if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) continue;
    if (line.includes('"tool_result"')) continue;
    if (line.includes('"isMeta":true') || line.includes('"isMeta": true')) continue;
    if (line.includes('"type":"image"') || line.includes('"type": "image"')) return 'Image';
    if (line.includes('"type":"document"') || line.includes('"type": "document"')) return 'Document';
  }
  return '';
}

/** One transcript's listing row from its head and tail, or null (a sidechain, or nothing to call it). */
export function sessionListingFromLite(
  sessionId: string,
  lite: LiteTranscript,
  sidecarTitle?: string,
): SessionListing | null {
  const { head, tail } = lite;
  const nl = head.indexOf('\n');
  const firstLine = nl >= 0 ? head.slice(0, nl) : head;
  if (firstLine.includes('"isSidechain":true') || firstLine.includes('"isSidechain": true')) return null;
  const customTitle = lastString(tail, 'customTitle') || sidecarTitle || lastString(head, 'customTitle')
    || lastString(tail, 'aiTitle') || lastString(head, 'aiTitle') || undefined;
  const prompt = firstPrompt(head) || undefined;
  const stamp = firstString(head, 'timestamp');
  let createdAt: number | undefined;
  if (stamp) {
    const parsed = Date.parse(stamp);
    if (!Number.isNaN(parsed)) createdAt = parsed;
  }
  const summary = customTitle || lastString(tail, 'lastPrompt') || lastString(tail, 'summary') || prompt || attachmentPrompt(head);
  if (!summary) return null;
  const tagLine = tail.split('\n').findLast((line) => line.includes('"type":"tag"') && line.includes('"tag":"'));
  return {
    sessionId,
    summary,
    lastModified: lite.lastModified,
    fileSize: lite.size,
    customTitle,
    firstPrompt: prompt,
    gitBranch: lastString(tail, 'gitBranch') || firstString(head, 'gitBranch') || undefined,
    cwd: lastTypedField(tail, 'relocated', 'relocatedCwd') || firstString(head, 'cwd') || undefined,
    tag: tagLine ? lastString(tagLine, 'tag') || undefined : undefined,
    createdAt,
  };
}

// --------------------------------------------------------------- the index

type Entry = {
  sessionId: string;
  /** The stat the row was read at; a refresh re-reads only when either moved. */
  size: number;
  mtimeMs: number;
  row: SessionListing | null;
};

export type RefreshStats = { files: number; stats: number; reads: number; maxInFlight: number; ms: number };

/** `items` through `worker`, at most `limit` at a time, results in order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(lanes);
  return results;
}

export class SessionIndex {
  private readonly entries = new Map<string, Entry>();
  private readonly fs: SessionIndexFs;
  private readonly concurrency: number;
  private last: RefreshStats = { files: 0, stats: 0, reads: 0, maxInFlight: 0, ms: 0 };

  constructor(private readonly root: string, options: { concurrency?: number; fs?: Partial<SessionIndexFs> } = {}) {
    this.fs = { ...defaultFs, ...options.fs };
    this.concurrency = options.concurrency ?? 8;
  }

  /** What the last refresh cost (fixtures, logs). */
  lastRefresh(): RefreshStats {
    return { ...this.last };
  }

  /**
   * Bring the index up to date with the directory and return the listing,
   * newest first, one row per session — the order and dedupe the SDK uses.
   * Callers serialize refreshes (sessions.ts runs one at a time).
   */
  async refresh(): Promise<SessionListing[]> {
    const started = Date.now();
    let inFlight = 0;
    let maxInFlight = 0;
    let reads = 0;
    const limited = async <R>(work: () => Promise<R>): Promise<R> => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try { return await work(); } finally { inFlight--; }
    };

    let dirs: string[];
    try {
      dirs = (await this.fs.readdir(this.root)).filter((entry) => entry.isDirectory()).map((entry) => join(this.root, entry.name));
    } catch {
      dirs = [];
    }
    const listed = await mapLimit(dirs, this.concurrency, (dir) => limited(async () => {
      try {
        return (await this.fs.names(dir)).flatMap((name) => {
          const match = SESSION_FILE.exec(name);
          return match ? [{ file: join(dir, name), sessionId: match[1] }] : [];
        });
      } catch {
        return [];
      }
    }));
    const files = listed.flat();
    const present = new Set(files.map(({ file }) => file));
    for (const file of this.entries.keys()) if (!present.has(file)) this.entries.delete(file);

    const stats = await mapLimit(files, this.concurrency, ({ file }) => limited(async () => {
      try { return await this.fs.stat(file); } catch { return null; }
    }));
    const changed: Array<{ file: string; sessionId: string; size: number; mtimeMs: number }> = [];
    files.forEach((candidate, index) => {
      const info = stats[index];
      const known = this.entries.get(candidate.file);
      if (!info) { this.entries.delete(candidate.file); return; } // a dangling wrapper link
      if (known && known.size === info.size && known.mtimeMs === info.mtimeMs) return;
      changed.push({ ...candidate, size: info.size, mtimeMs: info.mtimeMs });
    });

    await mapLimit(changed, this.concurrency, ({ file, sessionId, size, mtimeMs }) => limited(async () => {
      reads++;
      try {
        const lite = await this.fs.readLite(file);
        if (!lite) {
          this.entries.set(file, { sessionId, size, mtimeMs, row: null }); // empty: read again once it grows
          return;
        }
        const sidecar = lastString(lite.tail, 'customTitle') === undefined
          ? await this.fs.readSidecarTitle(file, sessionId) : undefined;
        // Keyed by the stat the bytes were read under, so a write racing this read is seen next time.
        this.entries.set(file, { sessionId, size: lite.size, mtimeMs: lite.mtimeMs, row: sessionListingFromLite(sessionId, lite, sidecar) });
      } catch {
        this.entries.delete(file);
      }
    }));

    // Directory order, newest copy of a session wins: the SDK's dedupe.
    const newest = new Map<string, SessionListing>();
    for (const { file } of files) {
      const entry = this.entries.get(file);
      if (!entry?.row) continue;
      const previous = newest.get(entry.sessionId);
      if (!previous || entry.row.lastModified > previous.lastModified) newest.set(entry.sessionId, entry.row);
    }
    const rows = [...newest.values()].sort((a, b) =>
      a.lastModified !== b.lastModified ? b.lastModified - a.lastModified
        : b.sessionId < a.sessionId ? -1 : b.sessionId > a.sessionId ? 1 : 0);
    this.last = { files: files.length, stats: files.length, reads, maxInFlight, ms: Date.now() - started };
    return rows;
  }
}
