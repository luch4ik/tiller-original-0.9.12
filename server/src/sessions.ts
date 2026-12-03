/**
 * The machine's whole Claude Code session store, read through the official
 * Agent SDK — every session ever run on this box, from any project, joined
 * with the live registry so the client can tell which ones have a terminal
 * attached right now.
 *
 * Why the SDK and not the jsonl files: the transcript format is documented
 * as unstable, and big tool outputs are spilled into `tool-results/` sidecar
 * files a raw parser would miss. `getSessionMessages` returns the resolved
 * post-compaction chain, which is also exactly what a resume would see.
 *
 * Live sessions are read-only here on purpose. `--resume` on a live session
 * does work (no lock), but the terminal process never sees the injected turn
 * — two writers interleave one transcript. So: watch live, write when idle.
 */
import { execFile } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import {
  existsSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  watch as fsWatch,
  type FSWatcher,
  mkdirSync,
  symlinkSync,
} from 'node:fs';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { SessionIndex, readLiteTranscript, readSidecarTitle, sessionListingFromLite } from './sessionIndex.js';
import { entryTime, resultStatus, oneLineText, settleInlineImages, toolItemFor, toolResultImages, userImagePart, type ToolMeta } from './claude.js';
import { nextBlockIndex, toolImageIds, transcriptIds } from './claude.js';
import { HttpError } from './httpError.js';
import { liveQuestions, parseAskUserQuestion, type LiveAsk, type LiveTarget, type PaneIO } from './liveQuestions.js';
import { readJsonState, writeJsonAtomic } from './stateFile.js';
import {
  desktopHasForegroundProcess,
  inspectDesktopSessions,
  type DesktopSessionSnapshot,
} from './desktopSessions.js';
import {
  clientsOfPane,
  matchTmuxPane,
  tmuxArgs,
  tmuxInventory,
  wrapperFromSocket,
  type TmuxInventory,
  type TmuxInventoryDeps,
} from './tmuxSockets.js';

export { tmuxArgs } from './tmuxSockets.js';

export type LiveInfo = {
  kind: string;
  /** `busy` / `idle` as the CLI writes it into its registry row. */
  state: string | null;
  name: string | null;
  nameSource?: string | null;
  cwd: string | null;
  startedAt: number | null;
  /** When `state` last changed (registry `statusUpdatedAt`, epoch ms). */
  statusUpdatedAt: number | null;
  /** With `state` "waiting": what the terminal is blocked on ("input needed", a dialog's own label…). */
  waitingFor?: string | null;
  pid: number | null;
  /** `/proc/<pid>/stat` field 22, paired with pid to defeat PID reuse. */
  procStart: number | null;
  tty: string | null;
  tmux: string | null;
  messagingSocketPath: string | null;
  version: string | null;
  /** The CLAUDE_CONFIG_DIR whose registry holds this row (`~/.claude`, `~/.config/<wrapper>/claude-config`). */
  home: string | null;
};

export type TerminalInfo = {
  available: boolean;
  kind: 'tmux' | null;
  label: string | null;
  /** Present only for a validated direct PTY that can be explicitly handed off. */
  takeover: { pid: number; procStart: number } | null;
};

/** `~/.claude` → claude; `~/.config/<wrapper>/claude-config` or `~/.config/<wrapper>` → wrapper. */
export function wrapperFromHome(home: string | null | undefined): string | null {
  if (!home) return null;
  if (basename(home) === '.claude') return 'claude';
  const wrapper = basename(home) === 'claude-config' ? basename(dirname(home))
    : basename(dirname(home)) === '.config' ? basename(home) : null;
  return wrapper && /^[a-z][a-z0-9-]*$/.test(wrapper) ? wrapper : null;
}

/**
 * Which wrapper owns a live session, best evidence first: the tmux server it
 * was found on (`agent-<wrapper>`), then the tmux session name the wrappers
 * mint (`<wrapper>-<HHMMSS>`, or `<wrapper>-r-<id>` for a resume), then the
 * config home the registry row lives in. A renamed session ("spore-monitor")
 * or a derived agent name ("nvx-59") never counts as a wrapper. Bare and
 * headless sessions fall back to "claude".
 */
export function wrapperOf(
  live: (Pick<LiveInfo, 'tmux' | 'name'> & Partial<Pick<LiveInfo, 'home'>>) | null | undefined,
  socket?: string | null,
): string {
  const fromSocket = wrapperFromSocket(socket ?? null);
  if (fromSocket) return fromSocket;
  if (typeof live?.tmux === 'string' && live.tmux) {
    const match = /^([a-z][a-z0-9-]*?)-(?:\d+|r-[0-9a-f]+)$/.exec(live.tmux.split(':')[0]);
    if (match) return match[1];
  }
  return wrapperFromHome(live?.home) ?? 'claude';
}

export type RegistryInfo = {
  pid: number;
  procStart: number;
  tty: string | null;
  tmux: string | null;
  messagingSocketPath: string | null;
  version: string | null;
  name: string | null;
  nameSource?: string | null;
  /** `busy` | `shell` | `idle` | `waiting` on Claude Code 2.1.28x. */
  status: string | null;
  statusUpdatedAt: number | null;
  /** With status `waiting`: what blocks the terminal ("input needed", "dialog open", …). */
  waitingFor?: string | null;
  cwd: string | null;
  startedAt: number | null;
  home: string | null;
};

let pidDomainMemo: string | null | undefined;
/**
 * This process's PID namespace, spelled the way Claude Code stamps registry
 * rows (`linux:<machine-id>:pid:[<inode>]`). A row from another namespace (a
 * sandboxed or containerised session) names a pid that means something else
 * here, so it can never be validated against our /proc.
 */
export function localPidDomain(): string | null {
  if (pidDomainMemo !== undefined) return pidDomainMemo;
  try {
    pidDomainMemo = `linux:${readFileSync('/etc/machine-id', 'utf8').trim()}:${readlinkSync('/proc/self/ns/pid')}`;
  } catch {
    pidDomainMemo = null;
  }
  return pidDomainMemo;
}

/**
 * Field 22 in `/proc/<pid>/stat` is the process start time (clock ticks since
 * boot). The command name in field 2 may contain spaces and `)`, so split
 * after its final closing parenthesis rather than on whitespace from byte 0.
 */
export function procStartFromStat(raw: string): number | null {
  const close = raw.lastIndexOf(')');
  if (close < 0) return null;
  const fields = raw.slice(close + 1).trim().split(/\s+/);
  const value = Number(fields[19]); // field 3 is fields[0]; field 22 is fields[19]
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function processStart(pid: number): number | null {
  try {
    return procStartFromStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

function processTty(pid: number, registryTty: unknown): string | null {
  if (typeof registryTty === 'string' && registryTty.startsWith('/dev/')) return registryTty;
  try {
    const target = readlinkSync(`/proc/${pid}/fd/0`);
    return target.startsWith('/dev/') ? target : null;
  } catch {
    return null;
  }
}

type RegistryRecord = { sessionId: string; info: RegistryInfo };

/**
 * Claude wrappers may intentionally keep their own config home. Their live
 * registry is still safe to discover locally: this reads only the small
 * process-identity JSON rows, never transcripts and never invokes a model.
 */
export function registrySearchRoots(home = homedir(), extraHomes: readonly string[] = home === homedir() ? liveConfigHomes() : []): string[] {
  const roots = [join(home, '.claude', 'sessions')];
  const config = join(home, '.config');
  try {
    for (const entry of readdirSync(config, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      roots.push(join(config, entry.name, 'claude-config', 'sessions'));
      // claude-alt, claude-alt2, claude-clean, … use `~/.config/<wrapper>` itself as CLAUDE_CONFIG_DIR.
      if (looksLikeConfigHome(join(config, entry.name))) roots.push(join(config, entry.name, 'sessions'));
    }
  } catch {
    /* a machine without ~/.config still has the ordinary Claude root */
  }
  for (const extra of extraHomes) {
    const root = join(extra, 'sessions');
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}

/** A directory Claude Code has run in as CLAUDE_CONFIG_DIR: a session registry next to its transcripts or settings. */
function looksLikeConfigHome(dir: string): boolean {
  return existsSync(join(dir, 'sessions')) && (existsSync(join(dir, 'projects')) || existsSync(join(dir, 'settings.json')));
}

const LIVE_HOMES_TTL_MS = 30_000;
let liveHomesCache: { at: number; homes: string[] } | null = null;

/**
 * CLAUDE_CONFIG_DIRs of this user's running `claude` processes, for wrappers
 * whose home follows no layout above. Reads only /proc comm + environ of our
 * own processes, memoized for 30 s.
 */
export function liveConfigHomes(procRoot = '/proc'): string[] {
  if (procRoot === '/proc' && liveHomesCache && Date.now() - liveHomesCache.at < LIVE_HOMES_TTL_MS) return liveHomesCache.homes;
  const homes = new Set<string>();
  const uid = process.getuid?.();
  let pids: string[] = [];
  try {
    pids = readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
  } catch {
    /* no procfs */
  }
  for (const pid of pids) {
    try {
      if (readFileSync(join(procRoot, pid, 'comm'), 'utf8').trim() !== 'claude') continue;
      if (uid !== undefined && procRoot === '/proc' && statSync(join(procRoot, pid)).uid !== uid) continue;
      const env = readFileSync(join(procRoot, pid, 'environ'), 'utf8').split('\0');
      const dir = env.find((line) => line.startsWith('CLAUDE_CONFIG_DIR='))?.slice('CLAUDE_CONFIG_DIR='.length);
      if (dir && dir.startsWith('/')) homes.add(dir.replace(/\/+$/, ''));
    } catch {
      /* the process exited, or is not ours */
    }
  }
  const result = [...homes].sort();
  if (procRoot === '/proc') liveHomesCache = { at: Date.now(), homes: result };
  return result;
}

const finiteOrNull = (value: unknown): number | null => {
  const n = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(n) ? n : null;
};

/**
 * Validate a registry row against the process identity that exists now.
 * `kill(pid, 0)` alone is insufficient: a stale row can name a PID that the
 * kernel has since reused. Claude records `/proc`'s start-time tick in
 * `procStart`, which lets us reject that false identity deterministically.
 *
 * The row also carries what `claude agents --json` would say about the
 * session (name, busy/idle status, cwd, start time); those ride along so the
 * hot path never has to boot the CLI.
 *
 * Exported for fixture-only tests; production uses the default `/proc` and
 * fd readers below.
 */
export function validatedRegistryRecord(
  value: unknown,
  readStart: (pid: number) => number | null = processStart,
  readTty: (pid: number, registryTty: unknown) => string | null = processTty,
  home: string | null = null,
  pidDomain: string | null = localPidDomain(),
): RegistryRecord | null {
  const row = value as any;
  const sessionId = typeof row?.sessionId === 'string' ? row.sessionId : '';
  const pid = Number(row?.pid);
  const recordedStart = Number(row?.procStart);
  if (
    !sessionId ||
    row?.kind !== 'interactive' ||
    // A pre-started spare process holds a placeholder id until a session claims it.
    row?.spare === true ||
    // A pid from another PID namespace is not ours to check (see localPidDomain).
    (typeof row?.pidDomain === 'string' && pidDomain !== null && row.pidDomain !== pidDomain) ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !Number.isSafeInteger(recordedStart) ||
    recordedStart <= 0
  ) {
    return null;
  }
  const actualStart = readStart(pid);
  if (actualStart === null || actualStart !== recordedStart) return null;
  return {
    sessionId,
    info: {
      pid,
      procStart: recordedStart,
      // Claude 2.1.247 can leave registry `tty` null even when it records a
      // tmux pane. The validated live process's stdin is the fallback.
      tty: readTty(pid, row.tty),
      tmux: typeof row.tmux === 'string' ? row.tmux : null,
      messagingSocketPath:
        typeof row.messagingSocketPath === 'string' ? row.messagingSocketPath : null,
      version: typeof row.version === 'string' ? row.version : null,
      name: typeof row.name === 'string' && row.name ? row.name : null,
      ...(typeof row.nameSource === 'string' ? { nameSource: row.nameSource } : {}),
      status: typeof row.status === 'string' && row.status ? row.status : null,
      statusUpdatedAt: finiteOrNull(row.statusUpdatedAt),
      ...(row.status === 'waiting' && typeof row.waitingFor === 'string' && row.waitingFor
        ? { waitingFor: row.waitingFor.slice(0, 80) } : {}),
      cwd: typeof row.cwd === 'string' && row.cwd ? row.cwd : null,
      startedAt: finiteOrNull(row.startedAt),
      home,
    },
  };
}

export function registryBySessionRoots(
  roots: readonly string[],
  readStart: (pid: number) => number | null = processStart,
  readTty: (pid: number, registryTty: unknown) => string | null = processTty,
): Map<string, RegistryInfo> {
  const result = new Map<string, RegistryInfo>();
  const conflicted = new Set<string>();
  // Wrapper homes may symlink `sessions` to the plain root: read each real
  // directory once, attributed to the first (canonical) path that names it.
  const seen = new Set<string>();
  for (const root of roots) {
    let files: string[];
    try {
      const key = realpathSync(root);
      if (seen.has(key)) continue;
      seen.add(key);
      files = readdirSync(root).filter((file) => file.endsWith('.json'));
    } catch {
      continue;
    }
    const home = dirname(root);
    for (const file of files) {
      try {
        const row = JSON.parse(readFileSync(join(root, file), 'utf8')) as any;
        const record = validatedRegistryRecord(row, readStart, readTty, home);
        if (!record || conflicted.has(record.sessionId)) continue;
        const previous = result.get(record.sessionId);
        if (
          previous &&
          (previous.pid !== record.info.pid || previous.procStart !== record.info.procStart)
        ) {
          // Two config homes claiming the same transcript with different live
          // owners is ambiguous. Refuse to steer either identity.
          result.delete(record.sessionId);
          conflicted.add(record.sessionId);
        } else {
          result.set(record.sessionId, record.info);
        }
      } catch {
        /* a torn registry row is ignored */
      }
    }
  }
  return result;
}

/**
 * Join `claude agents --json` to process-validated interactive registry rows.
 *
 * `agents --json` also reports fork/background jobs using their parent's
 * historical transcript id. Some of those rows are permanently `blocked`
 * with no PID; a running background job can have a PID but still does not own
 * the parent transcript's interactive writer. Neither kind may make that
 * historical transcript read-only. A row therefore locks a session only when
 * it is explicitly interactive and its PID agrees with the validated registry
 * identity for that same session id.
 */
export function liveSessionsFromRows(
  rows: unknown,
  registry: ReadonlyMap<string, RegistryInfo>,
): Map<string, LiveInfo> {
  if (!Array.isArray(rows)) throw new TypeError('claude agents returned a non-array payload');
  const map = new Map<string, LiveInfo>();
  for (const row of rows as any[]) {
    if (typeof row?.sessionId !== 'string' || row?.kind !== 'interactive') continue;
    const rowPid = Number(row.pid);
    if (!Number.isSafeInteger(rowPid) || rowPid <= 0) continue;
    const local = registry.get(row.sessionId);
    if (!local || local.pid !== rowPid) continue;
    map.set(row.sessionId, {
      kind: 'interactive',
      state:
        typeof row.state === 'string'
          ? row.state
          : typeof row.status === 'string'
            ? row.status
            : local.status,
      name: typeof row.name === 'string' ? row.name : local.name,
      ...(local.nameSource ? { nameSource: local.nameSource } : {}),
      cwd: typeof row.cwd === 'string' ? row.cwd : local.cwd,
      startedAt: Number.isFinite(Number(row.startedAt)) ? Number(row.startedAt) : local.startedAt,
      statusUpdatedAt: local.statusUpdatedAt,
      ...(local.waitingFor ? { waitingFor: local.waitingFor } : {}),
      pid: local.pid,
      procStart: local.procStart,
      tty: local.tty,
      tmux: local.tmux,
      messagingSocketPath: local.messagingSocketPath,
      version: local.version,
      home: local.home,
    });
  }
  return map;
}

export type SessionRow = {
  sessionId: string;
  title: string;
  cwd: string | null;
  updatedAt: number; // seconds, to match codex thread summaries
  size: number;
};

// ----------------------------------------------------------------- liveness

/**
 * Registry roots that hold at least one process-validated interactive row,
 * one per real directory (a wrapper home may symlink `sessions` to the plain
 * root). `claude agents --json` lists only the sessions of the one
 * CLAUDE_CONFIG_DIR it runs under, so the helm has to ask each home that has
 * something live; asking a home with nothing live is a wasted CLI boot.
 */
export function registryRootsWithLiveRows(
  roots: readonly string[],
  readStart: (pid: number) => number | null = processStart,
  readTty: (pid: number, registryTty: unknown) => string | null = processTty,
): string[] {
  const seen = new Set<string>();
  const live: string[] = [];
  for (const root of roots) {
    let key: string;
    let files: string[];
    try {
      key = realpathSync(root);
      files = readdirSync(root).filter((file) => file.endsWith('.json'));
    } catch {
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const hasLive = files.some((file) => {
      try {
        const row = JSON.parse(readFileSync(join(root, file), 'utf8'));
        return validatedRegistryRecord(row, readStart, readTty) !== null;
      } catch {
        return false;
      }
    });
    if (hasLive) live.push(root);
  }
  return live;
}

/** `claude agents --json` — the official listing of live sessions, scoped to
 * the CLAUDE_CONFIG_DIR it runs under. */
function agentRows(bin: string, configDir: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ['agents', '--json'],
      // The VPS runs this CLI cold at ~10s (small box, node boot + reindex
      // after upgrades) — 10s made the sessions browser fail until warmed.
      {
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

/** What `agents --json` adds to a registry row that lacks it (older CLIs). */
export type AgentEnrichment = {
  at: number;
  name: string | null;
  state: string | null;
  cwd: string | null;
  startedAt: number | null;
};

export const enrichmentKey = (pid: number, procStart: number): string => `${pid}:${procStart}`;

/**
 * The live map from the validated registry alone. Rows are authoritative for
 * liveness (pid + procStart) and, on current CLIs, for name/status/cwd; an
 * enrichment entry fills whatever a row leaves out. Pure, for fixtures.
 */
export function liveFromRegistry(
  registry: ReadonlyMap<string, RegistryInfo>,
  enrichment: ReadonlyMap<string, AgentEnrichment> = new Map(),
): Map<string, LiveInfo> {
  const map = new Map<string, LiveInfo>();
  for (const [sessionId, info] of registry) {
    const extra = enrichment.get(enrichmentKey(info.pid, info.procStart));
    map.set(sessionId, {
      kind: 'interactive',
      state: info.status ?? extra?.state ?? null,
      name: info.name ?? extra?.name ?? null,
      ...(info.nameSource ? { nameSource: info.nameSource } : {}),
      cwd: info.cwd ?? extra?.cwd ?? null,
      startedAt: info.startedAt ?? extra?.startedAt ?? null,
      statusUpdatedAt: info.statusUpdatedAt,
      ...(info.waitingFor ? { waitingFor: info.waitingFor } : {}),
      pid: info.pid,
      procStart: info.procStart,
      tty: info.tty,
      tmux: info.tmux,
      messagingSocketPath: info.messagingSocketPath,
      version: info.version,
      home: info.home,
    });
  }
  return map;
}

const LIVE_TTL_MS = 8000;
const ENRICH_TTL_MS = 60_000;
let liveCache: { at: number; value: Promise<Map<string, LiveInfo>> } | null = null;
const enrichments = new Map<string, AgentEnrichment>();
const enrichAttempts = new Map<string, number>();
const enrichInFlight = new Set<string>();

/**
 * Off the request path: ask one config home's CLI for the fields its registry
 * rows lack, at most once a minute per home, and let the next map rebuild
 * pick the answer up. A failure is silent — the registry already decided
 * liveness, this is only a nicer label.
 */
function scheduleEnrichment(bin: string, home: string, registry: ReadonlyMap<string, RegistryInfo>): void {
  const now = Date.now();
  if (enrichInFlight.has(home) || now - (enrichAttempts.get(home) ?? 0) < ENRICH_TTL_MS) return;
  enrichAttempts.set(home, now);
  enrichInFlight.add(home);
  const byPid = new Map<number, RegistryInfo>();
  for (const info of registry.values()) if (info.home === home) byPid.set(info.pid, info);
  void agentRows(bin, home)
    .then((rows) => {
      if (!Array.isArray(rows)) return;
      for (const row of rows as any[]) {
        const pid = Number(row?.pid);
        const local = byPid.get(pid);
        if (!local || row?.kind !== 'interactive' || typeof row?.sessionId !== 'string') continue;
        enrichments.set(enrichmentKey(pid, local.procStart), {
          at: Date.now(),
          name: typeof row.name === 'string' ? row.name : null,
          state: typeof row.state === 'string' ? row.state : typeof row.status === 'string' ? row.status : null,
          cwd: typeof row.cwd === 'string' ? row.cwd : null,
          startedAt: Number.isFinite(Number(row.startedAt)) ? Number(row.startedAt) : null,
        });
      }
      liveCache = null; // the next read merges the new labels
    })
    .catch(() => { /* registry stays authoritative */ })
    .finally(() => enrichInFlight.delete(home));
}

function buildLiveMap(bin: string): Map<string, LiveInfo> {
  const registry = registryBySessionRoots(registrySearchRoots());
  const map = liveFromRegistry(registry, enrichments);
  const needy = new Set<string>();
  for (const [sessionId, live] of map) {
    if (live.name !== null && live.state !== null) continue;
    const info = registry.get(sessionId);
    if (!info?.home) continue;
    const extra = enrichments.get(enrichmentKey(info.pid, info.procStart));
    if (!extra || Date.now() - extra.at > ENRICH_TTL_MS) needy.add(info.home);
  }
  for (const home of needy) scheduleEnrichment(bin, home, registry);
  return map;
}

/**
 * Every live interactive Claude session on this machine, across every config
 * home. The registry rows plus a /proc identity check decide liveness — no
 * CLI boot on the request path. `fresh` re-reads the registry and re-validates
 * every pid now instead of serving the eight-second memo; both are a few
 * milliseconds of synchronous file reads.
 */
export function liveSessionMap(bin: string, fresh = false): Promise<Map<string, LiveInfo>> {
  if (!fresh && liveCache && Date.now() - liveCache.at < LIVE_TTL_MS) return liveCache.value;
  const value = Promise.resolve().then(() => buildLiveMap(bin));
  liveCache = { at: Date.now(), value };
  return value;
}

/** Whether a live terminal can be addressed through a validated tmux pane. */
export function terminalInfo(live: LiveInfo | null | undefined): TerminalInfo {
  if (live?.kind !== 'interactive' || !live.pid || !live.procStart) {
    return { available: false, kind: null, label: null, takeover: null };
  }
  if (!live.tmux || !live.tty) {
    return {
      available: false,
      kind: null,
      label: live.name,
      takeover: { pid: live.pid, procStart: live.procStart },
    };
  }
  return { available: true, kind: 'tmux', label: live.name ?? live.tmux, takeover: null };
}

export type TakeoverLease = { pid: number; procStart: number };

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type ReleaseDirectDeps = {
  live: (bin: string) => Promise<Map<string, LiveInfo>>;
  readStart: (pid: number) => number | null;
  signal: (pid: number, signal: NodeJS.Signals) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

const releaseDirectDefaults: ReleaseDirectDeps = {
  live: (bin) => liveSessionMap(bin, true),
  readStart: processStart,
  signal: (pid, signal) => process.kill(pid, signal),
  sleep: wait,
  now: Date.now,
};

/**
 * Release one direct interactive Claude process after binding the request to
 * its freshly validated `(sessionId, pid, procStart)` identity. SIGTERM is the
 * hard ceiling: a changed identity or replacement owner always fails closed.
 */
export async function releaseDirectSession(
  bin: string,
  sessionId: string,
  expected: TakeoverLease,
  timeoutMs = 8_000,
  deps: ReleaseDirectDeps = releaseDirectDefaults,
): Promise<void> {
  const live = (await deps.live(bin)).get(sessionId);
  if (
    !live ||
    live.kind !== 'interactive' ||
    live.tmux !== null ||
    live.pid !== expected.pid ||
    live.procStart !== expected.procStart ||
    deps.readStart(expected.pid) !== expected.procStart
  ) {
    throw new Error('The direct Claude session changed owner; refresh before taking control.');
  }

  deps.signal(expected.pid, 'SIGTERM');
  const deadline = deps.now() + timeoutMs;
  while (deps.now() < deadline) {
    if (deps.readStart(expected.pid) !== expected.procStart) {
      const replacement = (await deps.live(bin)).get(sessionId);
      if (replacement) throw new Error('Another Claude process claimed the session during handoff.');
      return;
    }
    await deps.sleep(100);
  }
  throw new Error('Claude did not release the session; it was not force-killed.');
}

// ------------------------------------------------------------- tmux panes

const execFileAsync = promisify(execFile);
let terminalSend: Promise<void> = Promise.resolve();

export type ResolvedTmuxEndpoint = {
  /** `null` means tmux's default socket, retained for older unwrapped sessions. */
  socket: string | null;
  /** The pane's canonical target as tmux names it now (a rename changes it). */
  target: string;
  session: string;
  tty: string | null;
};

export type TmuxResolveDeps = Partial<TmuxInventoryDeps> & {
  readPpid?: (pid: number) => number | null;
  inventory?: TmuxInventory;
};

/**
 * Locate the exact tmux server and pane hosting an interactive process. Every
 * live server (`agent-*` wrappers and the default socket) is inventoried with
 * one `list-panes -a` each, memoised for two seconds, and the pane is matched
 * on the process's pty — which stays put when a session is renamed or resumed
 * under a new name, the case the old name-derived socket guess got wrong.
 */
export async function resolveTmuxEndpoint(
  live: LiveInfo,
  deps?: TmuxResolveDeps,
): Promise<ResolvedTmuxEndpoint | null> {
  if (!terminalInfo(live).available || !live.tmux || !live.tty) return null;
  if (!/^[A-Za-z0-9_.:@%-]+$/.test(live.tmux)) return null;
  const inventory = deps?.inventory ?? await tmuxInventory(inventoryDeps(deps));
  const pane = matchTmuxPane(inventory.panes, live, deps?.readPpid);
  return pane ? { socket: pane.socket, target: pane.target, session: pane.session, tty: pane.tty } : null;
}

function inventoryDeps(deps?: TmuxResolveDeps): Partial<TmuxInventoryDeps> | undefined {
  if (!deps) return undefined;
  const { run, sockets, now } = deps;
  const picked: Partial<TmuxInventoryDeps> = {};
  if (run) picked.run = run;
  if (sockets) picked.sockets = sockets;
  if (now) picked.now = now;
  return Object.keys(picked).length ? picked : undefined;
}

export type HeadedResult = { headed: boolean; endpoint: ResolvedTmuxEndpoint | null };

const HEADED_TTL_MS = 2000;
const headedMemo = new Map<string, { at: number; value: HeadedResult }>();

/**
 * Headedness for a batch of live rows from ONE tmux inventory (one list-panes
 * and one list-clients per server) and one desktop snapshot. A pane is headed
 * when a client attached to its session sits in a visible terminal's
 * foreground group; a direct PTY when the process itself does. Fails closed
 * when the compositor inventory is unavailable. Results are memoised per
 * (pid, procStart, tty) for two seconds.
 */
export async function headedTerminals(
  entries: Iterable<readonly [string, LiveInfo]>,
  desktop: DesktopSessionSnapshot,
  deps?: TmuxResolveDeps,
): Promise<Map<string, HeadedResult>> {
  const rows = [...entries];
  const result = new Map<string, HeadedResult>();
  const now = Date.now();
  const pending: Array<[string, LiveInfo, string | null]> = [];
  for (const [key, live] of rows) {
    if (live.kind !== 'interactive' || !live.pid || !live.procStart) {
      result.set(key, { headed: false, endpoint: null });
      continue;
    }
    const memoKey = deps ? null : `${live.pid}:${live.procStart}:${live.tty ?? ''}`;
    const memo = memoKey ? headedMemo.get(memoKey) : undefined;
    if (memo && now - memo.at < HEADED_TTL_MS) {
      result.set(key, memo.value);
      continue;
    }
    pending.push([key, live, memoKey]);
  }
  if (!pending.length) return result;
  const needInventory = pending.some(([, live]) => live.tmux && desktop.available);
  let inventory: TmuxInventory | null = null;
  if (needInventory) {
    try {
      inventory = deps?.inventory ?? await tmuxInventory(inventoryDeps(deps));
    } catch {
      inventory = null;
    }
  }
  for (const [key, live, memoKey] of pending) {
    let value: HeadedResult = { headed: false, endpoint: null };
    if (desktop.available) {
      if (!live.tmux) {
        value = { headed: desktopHasForegroundProcess(desktop, live.pid!, live.tty), endpoint: null };
      } else if (inventory) {
        const endpoint = await resolveTmuxEndpoint(live, { ...deps, inventory });
        const pane = endpoint ? inventory.panes.find((p) => p.socket === endpoint.socket && p.target === endpoint.target) : undefined;
        const headed = Boolean(pane) && clientsOfPane(inventory, pane!).some((client) =>
          desktopHasForegroundProcess(desktop, client.pid, client.tty));
        value = { headed, endpoint };
      }
    }
    if (memoKey) headedMemo.set(memoKey, { at: now, value });
    result.set(key, value);
  }
  if (headedMemo.size > 256) {
    for (const [key, entry] of headedMemo) if (now - entry.at >= HEADED_TTL_MS) headedMemo.delete(key);
  }
  return result;
}

/** True only when this live process currently has a visible terminal client.
 * Detached tmux panes remain live writers (and therefore read-only in Tiller),
 * but must not be advertised as "live now" beside headed laptop sessions. */
export async function terminalIsHeaded(
  live: LiveInfo,
  deps?: TmuxResolveDeps,
  desktop?: DesktopSessionSnapshot,
): Promise<boolean> {
  const snapshot = desktop ?? await inspectDesktopSessions();
  const result = await headedTerminals([['live', live]], snapshot, deps);
  return result.get('live')?.headed ?? false;
}

// ------------------------------------------------------------ pane writes

export type PaneDeps = {
  run: (args: string[]) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

const paneDefaults: PaneDeps = {
  run: async (args) => (await execFileAsync('tmux', args, { timeout: 3000, maxBuffer: 2 * 1024 * 1024 })).stdout,
  sleep: wait,
  now: Date.now,
};

/** Literal bracketed paste followed by Enter, through tmux's buffer namespace. */
export async function pastePane(
  endpoint: ResolvedTmuxEndpoint,
  text: string,
  deps: PaneDeps = paneDefaults,
): Promise<void> {
  const buffer = `tiller-${randomUUID()}`;
  await deps.run(tmuxArgs(endpoint.socket, ['set-buffer', '-b', buffer, '--', text]));
  await deps.run(tmuxArgs(endpoint.socket, ['paste-buffer', '-b', buffer, '-p', '-d', '-t', endpoint.target]));
  await deps.run(tmuxArgs(endpoint.socket, ['send-keys', '-t', endpoint.target, 'Enter']));
}

/** The TUI's Escape, then clear the prompt line Claude restores after it. */
export async function interruptPane(endpoint: ResolvedTmuxEndpoint, deps: PaneDeps = paneDefaults): Promise<void> {
  await deps.run(tmuxArgs(endpoint.socket, ['send-keys', '-t', endpoint.target, 'Escape']));
  // Claude restores the interrupted prompt text after Escape. Without
  // clearing that retained line, the subsequent steer is concatenated to
  // the old prompt (for example `histop now`) and `/exit` becomes `hi/exit`.
  // Give the TUI a beat to redraw, then clear only its current input line.
  await deps.sleep(250);
  await deps.run(tmuxArgs(endpoint.socket, ['send-keys', '-t', endpoint.target, 'C-u']));
}

/**
 * Whether a captured Claude TUI screen is waiting at an empty prompt: the
 * `❯` input line is present and no spinner ("· Thinking… (3s)", "esc to
 * interrupt") is on the tail. Heuristic by nature — callers time out.
 */
export function promptReady(screen: string): boolean {
  const lines = screen.split('\n').filter((line) => line.trim()).slice(-20);
  const tail = lines.join('\n');
  if (/esc to interrupt|ctrl\+c to interrupt/i.test(tail)) return false;
  if (/…\s*\((?:\d+m\s*)?\d+s\)/.test(tail) || /\((?:\d+m\s*)?\d+s\)\s*$/m.test(tail)) return false;
  return lines.some((line) => /^[│┃]?\s*[❯>›]\s*$/.test(line));
}

export const STEER_MIN_MS = 400;
export const STEER_READY_TIMEOUT_MS = 1500;

/**
 * Interrupt, wait for the prompt to come back (polling `capture-pane` between
 * 400 ms and 1.5 s after the Escape; at 1.5 s proceed regardless), then
 * paste the new instruction as the next real turn.
 */
export async function steerPane(
  endpoint: ResolvedTmuxEndpoint,
  text: string,
  deps: PaneDeps = paneDefaults,
): Promise<{ readyAfterMs: number; sawPrompt: boolean }> {
  const started = deps.now();
  await interruptPane(endpoint, deps);
  let sawPrompt = false;
  for (;;) {
    const elapsed = deps.now() - started;
    if (elapsed >= STEER_READY_TIMEOUT_MS) break;
    if (elapsed >= STEER_MIN_MS) {
      try {
        const screen = await deps.run(tmuxArgs(endpoint.socket, ['capture-pane', '-p', '-t', endpoint.target, '-S', '-30']));
        if (promptReady(screen)) {
          sawPrompt = true;
          break;
        }
      } catch {
        break; // the pane went away or capture is unavailable: proceed as before
      }
    }
    await deps.sleep(elapsed < STEER_MIN_MS ? Math.min(100, STEER_MIN_MS - elapsed) : 100);
  }
  const readyAfterMs = deps.now() - started;
  await pastePane(endpoint, text, deps);
  return { readyAfterMs, sawPrompt };
}

export type TerminalWriteOptions = {
  threadId?: string;
  clientId?: string;
  /** SSE broadcaster; when present the write is echoed as a userMessage item. */
  emit?: (method: string, params: unknown) => void;
  /** Upload paths pasted along with the text; the echo carries them as `localImage` parts. */
  images?: string[];
};

/** An attached upload for the terminal: the file on the helm and, when known, the name the sender saw. */
export type TerminalAttachment = { path: string; name?: string };

/**
 * What the live TUI is asked to read: the user's text, then one line per attached file with its
 * absolute path on this machine (owner 2026-09-20: "add img support to tiller live sessions … any
 * file"). Claude Code opens paths it is pointed at, so a plain line is enough; the original file
 * name travels in quotes because the upload store renames files to a uuid.
 */
export function terminalInjectionText(text: string, images: TerminalAttachment[] = []): string {
  const lines = images
    .filter((image) => typeof image?.path === 'string' && image.path.trim())
    .map((image) => `Attached image${image.name ? ` "${image.name.replace(/["\r\n]/g, '_')}"` : ''}: ${image.path}`);
  return [text.trim(), lines.join('\n')].filter(Boolean).join('\n\n');
}

/**
 * Terminal echoes. A write pasted into a live terminal is echoed at once (`terminal-<clientId>`);
 * the transcript row it becomes arrives later, in the terminal's own words: at once from an idle
 * TUI; from a busy turn as a `queued_command` attachment at the next tool boundary ("absorbed
 * mid-turn", Claude Code 2.1.2xx) or as an ordinary prompt when the turn ends; with Tiller's
 * "Attached image …: /path" lines turned into `[Image #N]` chips; several pastes merged into one
 * prompt when an Enter was swallowed. The helm keeps each write until its row is known and then
 * which row it is — across a re-armed watch, a re-hydration after eviction and a restart (the
 * store persists) — so every reading of the transcript hands clients that row under the echo's
 * id and clientId. Clients that had to guess by exact text kept the stale echo and appended it
 * after the reply (owner 2026-10-24: "I see my message after the response and then my message
 * before it too").
 */
type EchoRecord = {
  /** The echo item's id (`terminal-<clientId>`), or a private one for an echo noted without item. */
  id: string;
  /** The pasted text, line ends and trailing blanks normalized ('' once the row is known). */
  text: string;
  /** [echoCore] of [text]. */
  core: string;
  at: number;
  item?: Record<string, unknown>;
  /** The transcript row it became: an entry uuid, a queued prompt's source uuid, a rollout item id. */
  row?: string;
  boundAt?: number;
  /** The echo whose row took this write in as well (pastes the TUI merged into one prompt). */
  absorbedInto?: string;
};

/** Settled terminal deliveries are remembered this long: a retry inside it shares the first write. */
const ECHO_DEDUPE_MS = 30 * 60_000;
/** A write waits this long for its row: a busy turn holds a queued prompt behind a long tool call or subagent. */
export const ECHO_PENDING_MS = 2 * 60 * 60_000;
/** A found row keeps its echo identity this long: watch re-arms, re-hydrations and restarts re-apply it. */
export const ECHO_BOUND_MS = 24 * 60 * 60_000;
const ECHO_PENDING_CAP = 20;
const ECHO_BOUND_CAP = 64;
const ECHO_THREAD_CAP = 64;
/** A row the transcript dates this long before the paste is an older message with the same words. */
const ECHO_ROW_SKEW_MS = 60_000;
const normalizeEcho = (text: string) => text.replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').trim();
// The path is absolute, or gone: Claude Code drops it and the next merged paste may follow the colon directly.
const ATTACHED_IMAGE_LINE = /Attached image(?: "[^"\n]*")?:[ \t]*(?:\[Image #\d+\]|\/\S*)?/g;
const IMAGE_CHIP = /\[Image #\d+\]/g;

/**
 * The words of a write as a terminal keeps them: Tiller's "Attached image …: /path" lines (Claude
 * Code turns the path into an `[Image #N]` chip) and the chips themselves removed, whitespace runs
 * collapsed. The web store (`store.ts`) and the native one (`ChatStore.kt`) fold echoes by the same
 * function.
 */
export function echoCore(text: string): string {
  return text.replace(ATTACHED_IMAGE_LINE, ' ').replace(IMAGE_CHIP, ' ').replace(/\s+/g, ' ').trim();
}

const ATTACHED_IMAGE_PATH = /(Attached image(?: "[^"\n]*")?:)[ \t]*\/\S*/g;
const HAS_ATTACHED_PATH = /Attached image(?: "[^"\n]*")?:[ \t]*\//;

/**
 * Two attachment-only writes (no words left): the same "Attached image …:" labels — a laptop's
 * own image paste has none — and, when both still carry their paths, the same paths.
 */
export function sameAttachments(a: string, b: string): boolean {
  const labels = (text: string) => text.replace(IMAGE_CHIP, ' ').replace(ATTACHED_IMAGE_PATH, '$1').replace(/\s+/g, ' ').trim();
  const left = labels(a);
  if (!left || left !== labels(b)) return false;
  return HAS_ATTACHED_PATH.test(a) && HAS_ATTACHED_PATH.test(b) ? normalizeEcho(a) === normalizeEcho(b) : true;
}

export function terminalEchoItem(text: string, clientId: string | undefined, steered: boolean, images: string[] = []): Record<string, unknown> {
  return {
    id: `terminal-${clientId ?? randomUUID()}`,
    type: 'userMessage',
    text,
    content: [{ type: 'text', text }, ...images.map((path) => ({ type: 'localImage', path }))],
    ...(clientId ? { clientId } : {}),
    terminalInjected: true,
    status: 'completed',
    ...(steered ? { steered: true } : {}),
  };
}

const terminalEchoes = new Map<string, EchoRecord[]>();
/** Unset until first use: `TILLER_STATE_DIR/terminal-echoes.json`, or null (memory only). */
let echoStoreFile: string | null | undefined;

function echoStore(): Map<string, EchoRecord[]> {
  if (echoStoreFile === undefined) {
    const dir = process.env.TILLER_STATE_DIR;
    echoStoreFile = dir ? join(dir, 'terminal-echoes.json') : null;
    loadTerminalEchoes();
  }
  return terminalEchoes;
}

/** Keep echoes in `file` (null: in memory only), starting over from what it holds. */
export function configureTerminalEchoStore(file: string | null): void {
  terminalEchoes.clear();
  echoStoreFile = file;
  loadTerminalEchoes();
}

function loadTerminalEchoes(): void {
  if (!echoStoreFile) return;
  const saved = readJsonState(echoStoreFile, (value) => {
    const threads = (value as { threads?: unknown } | null)?.threads;
    if (!threads || typeof threads !== 'object' || Array.isArray(threads)) throw new Error('not an echo store');
    return threads as Record<string, unknown>;
  }, 'terminal echoes');
  for (const [threadId, rows] of Object.entries(saved ?? {})) {
    if (!Array.isArray(rows)) continue;
    const records = rows.flatMap((row: any): EchoRecord[] => {
      if (typeof row?.id !== 'string' || typeof row.text !== 'string' || !Number.isFinite(row.at)) return [];
      return [{
        id: row.id, text: row.text, core: echoCore(row.text), at: row.at,
        ...(row.item && typeof row.item === 'object' && !Array.isArray(row.item) ? { item: row.item } : {}),
        ...(typeof row.row === 'string' ? { row: row.row } : {}),
        ...(Number.isFinite(row.boundAt) ? { boundAt: row.boundAt } : {}),
        ...(typeof row.absorbedInto === 'string' ? { absorbedInto: row.absorbedInto } : {}),
      }];
    });
    if (records.length) terminalEchoes.set(threadId, records);
  }
}

function saveTerminalEchoes(): void {
  if (!echoStoreFile) return;
  const threads: Record<string, unknown[]> = {};
  for (const [threadId, records] of terminalEchoes) {
    threads[threadId] = records.map((record) => ({
      id: record.id,
      // A found row speaks for itself: it only takes the echo's identity.
      text: record.row ? '' : record.text,
      at: record.at,
      ...(record.item ? { item: record.row ? echoIdentity(record.item) : record.item } : {}),
      ...(record.row ? { row: record.row } : {}),
      ...(record.boundAt !== undefined ? { boundAt: record.boundAt } : {}),
      ...(record.absorbedInto ? { absorbedInto: record.absorbedInto } : {}),
    }));
  }
  try {
    writeJsonAtomic(echoStoreFile, { threads });
  } catch (error) {
    console.error(`[terminal echoes] ${echoStoreFile} was not saved: ${(error as Error).message}`);
  }
}

/** What a found row takes from its echo: everything but the words. */
function echoIdentity(item: Record<string, unknown>): Record<string, unknown> {
  const identity: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) if (key !== 'text' && key !== 'content') identity[key] = value;
  const media = Array.isArray(item.content) ? (item.content as any[]).filter((part) => part?.type === 'localImage') : [];
  if (media.length) identity.content = media;
  return identity;
}

/** The thread's echoes still inside their windows; expired ones are dropped. */
function echoesOf(threadId: string, now: number): EchoRecord[] | undefined {
  const store = echoStore();
  const records = store.get(threadId);
  if (!records) return undefined;
  const live = records.filter((record) => record.row
    ? now - (record.boundAt ?? record.at) < ECHO_BOUND_MS
    : now - record.at < ECHO_PENDING_MS);
  if (live.length === records.length) return records;
  if (live.length) store.set(threadId, live);
  else store.delete(threadId);
  return live.length ? live : undefined;
}

/** At most [ECHO_PENDING_CAP] pending and [ECHO_BOUND_CAP] found echoes per thread, oldest out first. */
function capEchoes(records: EchoRecord[]): void {
  for (const bound of [false, true]) {
    let excess = records.filter((record) => Boolean(record.row) === bound).length - (bound ? ECHO_BOUND_CAP : ECHO_PENDING_CAP);
    for (let i = 0; excess > 0 && i < records.length;) {
      if (Boolean(records[i].row) === bound) {
        records.splice(i, 1);
        excess--;
      } else i++;
    }
  }
}

/** Remember a write the helm just echoed; the transcript row it becomes takes the echo's identity. */
export function noteTerminalEcho(threadId: string, text: string, now = Date.now(), item?: Record<string, unknown>): void {
  const store = echoStore();
  for (const id of [...store.keys()]) echoesOf(id, now);
  const records = echoesOf(threadId, now) ?? [];
  records.push({
    id: typeof item?.id === 'string' && item.id ? item.id : `echo-${randomUUID()}`,
    text: normalizeEcho(text), core: echoCore(text), at: now, ...(item ? { item } : {}),
  });
  capEchoes(records);
  store.delete(threadId);
  store.set(threadId, records);
  while (store.size > ECHO_THREAD_CAP) store.delete(store.keys().next().value as string);
  saveTerminalEchoes();
}

/** The echo of a write to a live terminal, remembered for the transcript row it becomes. */
export function noteTerminalEchoItem(threadId: string, text: string, clientId: string | undefined, steered: boolean,
  images: string[] = []): Record<string, unknown> {
  const item = terminalEchoItem(text, clientId, steered, images);
  noteTerminalEcho(threadId, text, Date.now(), item);
  return item;
}

function echoTerminalWrite(text: string, opts: TerminalWriteOptions, steered: boolean): void {
  if (!opts.threadId) return;
  const item = noteTerminalEchoItem(opts.threadId, text, opts.clientId, steered, opts.images ?? []);
  opts.emit?.('item/completed', { threadId: opts.threadId, item });
  kickWatch(opts.threadId);
}

/** Consume a matching echo: true when this transcript row was already shown. */
export function consumeEcho(threadId: string, text: string, now = Date.now()): boolean {
  return Boolean(matchEcho(threadId, { key: null, text, at: null }, now));
}

type EchoMatch = { record: EchoRecord; absorbed: EchoRecord[] };

/**
 * Which write a transcript row is: the one already found at `key`, else the oldest pending write
 * with the same [echoCore] (the row not older than the paste), else a run of consecutive pending
 * writes whose words, joined in send order, are the row's — the TUI merged them into one prompt.
 * A new match is bound to `key`, so the next reading of the row finds it without its words. A
 * snapshot read newest row first takes the newest such write (`newestFirst`), so repeated identical
 * writes keep their order either way.
 */
function matchEcho(threadId: string, row: { key: string | null; text: string; at: number | null }, now: number,
  newestFirst = false): EchoMatch | undefined {
  const records = echoesOf(threadId, now);
  if (!records) return undefined;
  if (row.key) {
    const found = records.find((record) => record.row === row.key && !record.absorbedInto);
    if (found) return { record: found, absorbed: records.filter((record) => record.absorbedInto === found.id) };
  }
  const core = echoCore(row.text);
  const pending = records.filter((record) => !record.row && (row.at === null || row.at >= record.at - ECHO_ROW_SKEW_MS));
  const says = (record: EchoRecord) => record.core === core && (core !== '' || sameAttachments(record.text, row.text));
  const same = newestFirst ? pending.findLast(says) : pending.find(says);
  const run = same ? [same] : core ? mergedWrites(pending, core) : undefined;
  if (!run) return undefined;
  const [record, ...absorbed] = run;
  record.row = row.key ?? `matched-${record.id}`;
  record.boundAt = now;
  record.text = '';
  record.core = '';
  for (const other of absorbed) Object.assign(other, { row: record.row, boundAt: now, absorbedInto: record.id, text: '', core: '' });
  capEchoes(records);
  saveTerminalEchoes();
  return { record, absorbed };
}

/** Consecutive pending writes whose words, joined in send order, are exactly `core`. */
function mergedWrites(pending: EchoRecord[], core: string): EchoRecord[] | undefined {
  for (let start = 0; start < pending.length; start++) {
    if (!pending[start].core || !core.startsWith(pending[start].core)) continue;
    let joined = pending[start].core;
    for (let end = start + 1; end < pending.length; end++) {
      if (!pending[end].core) continue; // an attachment-only write leaves no words behind
      joined = `${joined} ${pending[end].core}`;
      if (joined === core) return pending.slice(start, end + 1);
      if (!core.startsWith(joined)) break;
    }
  }
  return undefined;
}

/** The row takes its echo's id, client id and attachments; a merged prompt also names the writes it took in. */
function applyEchoIdentity(item: Record<string, unknown>, match: EchoMatch): void {
  const echo = match.record.item;
  if (!echo) return;
  const content: any[] = Array.isArray(item.content) ? [...(item.content as any[])] : [];
  const paths = new Set(content.filter((part) => part?.type === 'localImage').map((part) => part.path));
  for (const record of [match.record, ...match.absorbed]) {
    const parts = record.item?.content;
    for (const part of Array.isArray(parts) ? parts : []) {
      if (part?.type !== 'localImage' || typeof part.path !== 'string' || paths.has(part.path)) continue;
      paths.add(part.path);
      content.push(part);
    }
  }
  Object.assign(item, { ...echo, ...item, id: echo.id, content });
  if (!match.absorbed.length) return;
  // One prompt, several writes: the words are the transcript's, and the other writes are this row now.
  item.text = userItemText(item);
  item.absorbedIds = match.absorbed.map((record) => record.id);
  const clients = match.absorbed.map((record) => record.item?.clientId).filter((id): id is string => typeof id === 'string' && id !== '');
  if (clients.length) item.absorbedClientIds = clients;
}

const userItemText = (item: Record<string, unknown>): string => (Array.isArray(item.content) ? item.content as any[] : [])
  .filter((part) => part?.type === 'text' && typeof part.text === 'string')
  .map((part) => part.text as string)
  .join('\n');

const entryKey = (entry: any): string | null => (typeof entry?.uuid === 'string' && entry.uuid ? entry.uuid : null);

/**
 * A transcript user row (`key`: what names it in the transcript; `at`: when it was written) that is
 * a write the helm echoed takes that echo's identity. False when the row is not to be shown again:
 * an echo noted without item metadata already stands for it.
 */
function foldEcho(threadId: string, item: Record<string, unknown>, key: string | null, at: number | null, now = Date.now(),
  newestFirst = false): boolean {
  const match = matchEcho(threadId, { key, text: userItemText(item), at }, now, newestFirst);
  if (!match) return true;
  if (!match.record.item) return false;
  applyEchoIdentity(item, match);
  return true;
}

/**
 * Rows of a live Codex terminal (its rollout snapshot, or rows its tail just read) that are writes
 * the helm echoed take the echo's identity, keyed by the rollout item id; `timeOf` dates a row, so
 * an older message with the same words stays its own. A snapshot is read newest row first.
 */
export function foldTerminalEchoRows(threadId: string, items: Iterable<any>, timeOf: (itemId: string) => number | null = () => null,
  snapshot = false): void {
  const now = Date.now();
  if (!echoesOf(threadId, now)) return;
  const rows = [...items].filter((item) => item?.type === 'userMessage' && typeof item.id === 'string' && item.id);
  if (snapshot) rows.reverse();
  for (const item of rows) foldEcho(threadId, item, item.id, timeOf(item.id), now, snapshot);
}

type ClaudeDelivery = { text: string; steered: boolean; at: number; settled: boolean; promise: Promise<TerminalInfo> };
const claudeDeliveries = new Map<string, ClaudeDelivery>();

/** Retries share the in-flight write; an uncertain paste is never injected twice. */
export function claudeTerminalDelivery(sessionId: string, text: string, opts: TerminalWriteOptions, steered: boolean,
  operation: (submitting: () => void) => Promise<TerminalInfo>): Promise<TerminalInfo> {
  const key = opts.clientId ? `${sessionId}\0${opts.clientId}` : null;
  const now = Date.now();
  for (const [id, entry] of claudeDeliveries) if (entry.settled && now - entry.at >= ECHO_DEDUPE_MS) claudeDeliveries.delete(id);
  const previous = key ? claudeDeliveries.get(key) : null;
  if (previous) {
    if (previous.text !== text || previous.steered !== steered) return Promise.reject(new HttpError(409, 'conflict', false, 'This message ID was already used for different terminal input.'));
    return previous.promise;
  }
  let submitted = false;
  const promise = Promise.resolve().then(() => operation(() => { submitted = true; }));
  if (key) {
    const entry = { text, steered, at: now, settled: false, promise };
    claudeDeliveries.set(key, entry);
    void promise.then(() => { entry.settled = true; }, () => {
      entry.settled = true;
      if (!submitted && claudeDeliveries.get(key) === entry) claudeDeliveries.delete(key);
    });
    for (const [id, value] of claudeDeliveries) {
      if (claudeDeliveries.size <= 256) break;
      if (value.settled) claudeDeliveries.delete(id);
    }
  }
  return promise;
}

async function liveEndpoint(bin: string, sessionId: string, verb: string): Promise<{ live: LiveInfo; info: TerminalInfo }> {
  const live = (await liveSessionMap(bin, true)).get(sessionId);
  const info = terminalInfo(live);
  if (!live || !info.available || !live.tmux) {
    throw new HttpError(409, 'conflict', false, `This session has no validated tmux terminal to ${verb}.`);
  }
  return { live, info };
}

/**
 * Send a literal, bracketed paste followed by Enter to the pane owning a live
 * Claude TUI. This is deliberately separate from peer-mail: it is a real TUI
 * turn, and callers must label it as terminal injection in the UI. On success
 * the write is echoed as a completed `userMessage` (`terminalInjected: true`)
 * so clients render it at once, and the thread's watch is kicked.
 */
export async function sendToTerminal(
  bin: string,
  sessionId: string,
  text: string,
  opts: TerminalWriteOptions = {},
): Promise<TerminalInfo> {
  return claudeTerminalDelivery(sessionId, text, opts, false, async submitting => {
  const { live, info } = await liveEndpoint(bin, sessionId, 'inject into');
  // tmux has one global buffer namespace. Serialize writes so two explicit
  // sends cannot paste each other into the same terminal.
  terminalSend = terminalSend.catch(() => {}).then(async () => {
    const endpoint = await resolveTmuxEndpoint(live);
    if (!endpoint) {
      throw new HttpError(409, 'conflict', false, 'The tmux pane no longer matches Claude’s live terminal.');
    }
    submitting();
    await pastePane(endpoint, text);
  });
  await terminalSend;
  echoTerminalWrite(text, opts, false);
  return info;
  });
}

/**
 * Interrupt the live terminal's running turn (the TUI's Escape), so a steer
 * can land as the next real user turn instead of queueing behind a long one.
 * Same pane/tty validation as sendToTerminal; explicit action only.
 */
export async function interruptTerminal(bin: string, sessionId: string): Promise<TerminalInfo> {
  const { live, info } = await liveEndpoint(bin, sessionId, 'interrupt');
  terminalSend = terminalSend.catch(() => {}).then(async () => {
    const endpoint = await resolveTmuxEndpoint(live);
    if (!endpoint) {
      throw new HttpError(409, 'conflict', false, 'The tmux pane no longer matches Claude’s live terminal.');
    }
    await interruptPane(endpoint);
  });
  await terminalSend;
  return info;
}

/** Interrupt + wait for the prompt + paste, as one serialized terminal write. */
export async function steerTerminal(
  bin: string,
  sessionId: string,
  text: string,
  opts: TerminalWriteOptions = {},
): Promise<TerminalInfo> {
  return claudeTerminalDelivery(sessionId, text, opts, true, async submitting => {
  const { live, info } = await liveEndpoint(bin, sessionId, 'steer');
  terminalSend = terminalSend.catch(() => {}).then(async () => {
    const endpoint = await resolveTmuxEndpoint(live);
    if (!endpoint) {
      throw new HttpError(409, 'conflict', false, 'The tmux pane no longer matches Claude’s live terminal.');
    }
    submitting();
    await steerPane(endpoint, text);
  });
  await terminalSend;
  echoTerminalWrite(text, opts, true);
  return info;
  });
}

// ------------------------------------------------------------------- browse

/**
 * The listing comes from an incremental index of the helm's config home
 * (`sessionIndex.ts`): a refresh stats every transcript and re-reads only the
 * ones whose size or mtime moved, eight at a time. (The SDK's `listSessions`
 * opened all ~1,350 at once on every refresh: 8–39 s of a saturated libuv pool
 * a minute on 2026-10-10.) The last listing is served instantly for as long
 * as the project directories are unchanged; an fs.watch on each config home's
 * `projects` marks it dirty (debounced 500 ms), after which the stale list is
 * still served while ONE refresh runs off the request path — at most every
 * 2 s after a new/removed transcript, every minute for mere appends. When
 * watching is unavailable the old 10 s TTL applies.
 */
const SESSION_LIST_TTL_MS = 10_000;
const LIST_DEBOUNCE_MS = 500;
const LIST_GAP_RENAME_MS = 2_000;
// An append only moves titles/order; the live state is pushed from the registry. With several busy
// sessions appending every second the SDK re-scanned all ~1,300 transcripts every 10 s — the largest
// steady-state cost of the helm on the laptop (2026-09-20: ~20 % of a core). One scan a minute is plenty.
const LIST_GAP_CHANGE_MS = 60_000;

let listValue: { at: number; rows: unknown[] } | null = null;
let listInflight: Promise<unknown[]> | null = null;
let listDirty = false;
let listWatching = false;
let listWatchers: FSWatcher[] = [];
let listRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let listDebounce: ReturnType<typeof setTimeout> | null = null;
let listPendingGap = LIST_GAP_CHANGE_MS;
let listLastStart = 0;
const listRefreshListeners = new Set<() => void>();

export function forgetSessionList(): void {
  listValue = null;
  listDirty = true;
}

/** Called after a background listing lands (the sessions push re-sends). */
export function onSessionListRefresh(listener: () => void): () => void {
  listRefreshListeners.add(listener);
  return () => listRefreshListeners.delete(listener);
}

/** The directory the SDK lists: `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`. */
export function sessionListRoot(): string {
  return join((process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')).normalize('NFC'), 'projects');
}

let listIndex: SessionIndex | null = null;
let listIndexRoot = '';

/** The index behind the listing (one per root; a changed config dir starts over). */
export function sessionListIndex(): SessionIndex {
  const root = sessionListRoot();
  if (!listIndex || listIndexRoot !== root) {
    listIndex = new SessionIndex(root);
    listIndexRoot = root;
  }
  return listIndex;
}

function startListRefresh(): Promise<unknown[]> {
  if (listInflight) return listInflight;
  listDirty = false;
  listLastStart = Date.now();
  const promise = Promise.resolve()
    .then(() => sessionListIndex().refresh() as Promise<unknown[]>)
    .then((rows) => {
      listValue = { at: Date.now(), rows };
      for (const listener of listRefreshListeners) {
        try { listener(); } catch { /* a listener must not break the listing */ }
      }
      return rows;
    })
    .finally(() => {
      if (listInflight === promise) listInflight = null;
    });
  listInflight = promise;
  return promise;
}

function scheduleListRefresh(minGapMs: number): void {
  listPendingGap = Math.min(listPendingGap, minGapMs);
  if (listRefreshTimer) return;
  const now = Date.now();
  const delay = Math.max(0, listLastStart + listPendingGap - now);
  listRefreshTimer = setTimeout(() => {
    listRefreshTimer = null;
    listPendingGap = LIST_GAP_CHANGE_MS;
    if (listDirty) void startListRefresh().catch(() => {});
  }, delay);
  listRefreshTimer.unref?.();
}

/** Mark the listing stale; `rename` (a transcript appeared/vanished) refreshes sooner than an append. */
export function markSessionListDirty(kind: 'rename' | 'change' = 'change'): void {
  listDirty = true;
  const gap = kind === 'rename' ? LIST_GAP_RENAME_MS : LIST_GAP_CHANGE_MS;
  listPendingGap = Math.min(listPendingGap, gap);
  if (listDebounce) return;
  listDebounce = setTimeout(() => {
    listDebounce = null;
    if (listValue) scheduleListRefresh(listPendingGap);
  }, LIST_DEBOUNCE_MS);
  listDebounce.unref?.();
}

/**
 * Whether a change under a `projects` directory can move the listing: only a
 * top-level `<slug>/<session>.jsonl` can. Subagent transcripts
 * (`<slug>/<session>/subagents/*.jsonl`) and spilled `tool-results/` files
 * change constantly while an agent works and never appear in it. An event
 * without a file name might be anything, so it counts.
 */
export function listingEventMatters(filename: string | null): boolean {
  if (!filename) return true;
  const parts = filename.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 && parts[parts.length - 1].endsWith('.jsonl');
}

/** Real `projects` directories across every config home, once each. */
export function projectsDirs(roots: readonly string[] = registrySearchRoots()): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const root of roots) {
    const dir = join(dirname(root), 'projects');
    try {
      const key = realpathSync(dir);
      if (seen.has(key) || !statSync(dir).isDirectory()) continue;
      seen.add(key);
      dirs.push(dir);
    } catch {
      /* a home without transcripts */
    }
  }
  return dirs;
}

/**
 * Watch every config home's transcripts so the session list can be served
 * from memory and still be right. Returns false (TTL fallback) when no
 * directory could be watched.
 */
export function startSessionListWatch(dirs: string[] = projectsDirs()): boolean {
  stopSessionListWatch();
  const projects = new Map<string, FSWatcher>();
  const add = (dir: string, onChange: (event: string, filename: string | Buffer | null) => void) => {
    if (projects.has(dir)) return;
    try {
      const watcher = fsWatch(dir, { persistent: false }, onChange);
      watcher.on('error', () => {
        watcher.close();
        projects.delete(dir);
        listWatchers = listWatchers.filter(w => w !== watcher);
        listWatching = listWatchers.length > 0;
      });
      projects.set(dir, watcher);
      listWatchers.push(watcher);
    } catch { /* unwatchable directory: TTL covers it */ }
  };
  for (const root of dirs) {
    const scan = () => {
      let entries;
      try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
      const current = new Set(entries.filter(entry => entry.isDirectory()).map(entry => join(root, entry.name)));
      for (const [dir, watcher] of projects) {
        if (dirname(dir) !== root || current.has(dir)) continue;
        watcher.close(); projects.delete(dir);
        listWatchers = listWatchers.filter(w => w !== watcher);
      }
      for (const dir of current) add(dir, (event, filename) => {
        if (filename && !String(filename).endsWith('.jsonl')) return;
        markSessionListDirty(event === 'rename' ? 'rename' : 'change');
      });
    };
    add(root, () => { scan(); markSessionListDirty('rename'); });
    scan();
  }
  listWatching = listWatchers.length > 0;
  return listWatching;
}

export function stopSessionListWatch(): void {
  for (const watcher of listWatchers) watcher.close();
  listWatchers = [];
  listWatching = false;
  if (listDebounce) { clearTimeout(listDebounce); listDebounce = null; }
  if (listRefreshTimer) { clearTimeout(listRefreshTimer); listRefreshTimer = null; }
}

export function sessionListState(): { watching: boolean; dirty: boolean; cachedAt: number | null; watcherCount: number } {
  return { watching: listWatching, dirty: listDirty, cachedAt: listValue?.at ?? null, watcherCount: listWatchers.length };
}

let listWatchArmed = false;

function cachedSessionList(): Promise<unknown[]> {
  if (!listWatchArmed) {
    listWatchArmed = true;
    startSessionListWatch();
  }
  if (listValue) {
    if (listWatching) {
      if (listDirty) scheduleListRefresh(listPendingGap); // stale-while-revalidate
      return Promise.resolve(listValue.rows);
    }
    if (Date.now() - listValue.at < SESSION_LIST_TTL_MS) return Promise.resolve(listValue.rows);
  }
  return startListRefresh();
}

export async function browseSessions(limit: number): Promise<SessionRow[]> {
  const all = (await cachedSessionList()) as any[];
  const rows: SessionRow[] = [];
  for (const s of all) {
    if (typeof s?.sessionId !== 'string' || !(s.fileSize > 0)) continue;
    const title = String(s.customTitle ?? s.summary ?? s.firstPrompt ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 96);
    rows.push({
      sessionId: s.sessionId,
      title: title || 'untitled',
      cwd: typeof s.cwd === 'string' ? s.cwd : null,
      updatedAt: Math.floor((s.lastModified ?? s.createdAt ?? 0) / 1000),
      size: s.fileSize ?? 0,
    });
    if (rows.length >= limit) break; // listSessions is already newest-first
  }
  return rows;
}

/** Name precedence is shared by inventories and fixtures. */
export function liveAgentName(info: Pick<LiveInfo, 'name' | 'nameSource'>, title: string): string | null {
  return info.nameSource === 'derived' && title && title !== 'untitled' && title !== info.name ? null : info.name;
}

/** A live wrapper may not have appeared in the shared transcript index yet. */
export async function liveSessionRow(sessionId: string, info: LiveInfo, home = homedir()): Promise<SessionRow> {
  const fallback = { sessionId, title: info.name || `Claude ${sessionId.slice(0, 8)}`, cwd: info.cwd,
    updatedAt: Math.floor((info.startedAt ?? Date.now()) / 1000), size: 0 };
  const file = ensureSharedTranscript(sessionId, home);
  if (!file) return fallback;
  try {
    const lite = await readLiteTranscript(file);
    if (!lite) return fallback;
    const listing = sessionListingFromLite(sessionId, lite, await readSidecarTitle(file, sessionId));
    return { sessionId, title: String(listing?.customTitle ?? listing?.summary ?? fallback.title).replace(/\s+/g, ' ').trim().slice(0, 96),
      cwd: listing?.cwd ?? info.cwd, updatedAt: Math.floor(lite.lastModified / 1000), size: lite.size };
  } catch { return fallback; }
}

/** The cached listing's row for one session, or null. Never a fresh parse. */
export async function cachedSessionRow(sessionId: string): Promise<any | null> {
  const all = (await cachedSessionList()) as any[];
  return all.find((s) => s?.sessionId === sessionId) ?? null;
}

// ------------------------------------------------------------ the mapper

/**
 * Session messages → tiller items, in the same vocabulary the live engine
 * emits, so Transcript renders history and live turns identically. Each
 * jsonl entry carries one content block; tool_use opens an item that the
 * later tool_result entry closes.
 */
type Cursor = {
  seq: number;
  pending: Map<string, ToolMeta>;
  /** Blocks read so far per API message id: a block's index there names its row (transcriptIds). */
  blocks?: Map<string, number>;
};

type MapEvent = { phase: 'open' | 'close' | 'done'; item: Record<string, unknown> };

/** User strings the CLI injects around the human's real prompts. */
const SYNTHETIC_USER =
  /^(Caveat: The messages below|<system-reminder|<task-notification|<local-command|\[Request interrupted|This session is being continued from a previous conversation)/;

/**
 * Claude Code's own annotations ride as `isMeta` user rows: `[Image: original
 * WxH, displayed at …]` after a resized image, skill bodies, coordinator
 * nudges, classifier notices — and messages from other sessions or channels.
 * Agent SDK 0.3.310 `getSessionMessages` (hydration) drops every one of them
 * except those whose origin is a peer, channel, observer or Slack ping
 * (`hxe`/`ewe` in sdk.mjs), and marks the rest it keeps `is_meta`. The live
 * tail reads raw rows, so it applies the same rule: both paths then hand
 * mapEntries the same rows, and every later id agrees. None of them is the
 * owner speaking, so none is a user bubble: the shown ones become a note.
 */
const SHOWN_META_ORIGINS = new Set(['peer', 'channel', 'observer', 'observer-activity', 'slack-ping']);
function metaRow(entry: any): 'note' | 'hidden' | null {
  if (entry?.isSidechain === true || entry?.teamName) return 'hidden';
  const meta = entry?.isMeta === true || entry?.is_meta === true || entry?.isCompactSummary === true || entry?.isVisibleInTranscriptOnly === true;
  if (!meta) return null;
  return SHOWN_META_ORIGINS.has(entry?.origin?.kind) ? 'note' : 'hidden';
}

const NOTE_LABEL: Record<string, string> = { peer: 'From another session', channel: 'Channel message', observer: 'Observer', 'observer-activity': 'Observer', 'slack-ping': 'Slack' };
/** A shown meta row as a `tiller/sys` note: who it is from, and its body without the CLI's wrapper. */
function metaNote(entry: any, nextId: () => string): Record<string, unknown> | null {
  const raw = oneLineText(entry?.message?.content) || (typeof entry?.message?.content === 'string' ? entry.message.content : '');
  const body = (/<agent-message\b[^>]*>([\s\S]*?)<\/agent-message>/.exec(raw)?.[1] ?? raw.replace(/^Another Claude session sent a message:\s*/, '')).trim();
  if (!body) return null;
  const label = NOTE_LABEL[entry?.origin?.kind] ?? 'Note';
  return { type: 'tiller/sys', id: nextId(), kind: 'note', status: 'note', label, text: body.length > 4000 ? body.slice(0, 3999) + '…' : body };
}

/** `settle` gives image rows their paths now (a live tail); hydration settles only the rows it keeps. */
function mapEntries(prefix: string, cursor: Cursor, entries: any[], settle = true): MapEvent[] {
  const events: MapEvent[] = [];
  const push = (phase: MapEvent['phase'], item: Record<string, unknown>) =>
    events.push({ phase, item });
  // Rows are named by the transcript's own identifiers, as the live engine names
  // them (claude.ts transcriptIds): a re-read — after a helm restart, or of a
  // tail that drifted — lands on the rows clients hold. The position counter
  // only names what carries no identifier.
  const nextId = () => `${prefix}-h${++cursor.seq}`;

  for (const entry of entries) {
    if (entry?.parent_tool_use_id) continue; // sidechain safety
    const message = entry?.message ?? {};

    if (entry?.type === 'user') {
      // Meta rows (see metaRow): never a user bubble. An image's size rides on
      // its own imageView row instead (settleInlineImages).
      const meta = metaRow(entry);
      if (meta === 'hidden') continue;
      if (meta === 'note') {
        const note = metaNote(entry, () => transcriptIds.note(prefix, entry?.uuid) ?? nextId());
        if (note) push('done', note);
        continue;
      }
      const content = message.content;
      if (typeof content === 'string') {
        const text = content.trim();
        if (text && !SYNTHETIC_USER.test(text)) {
          push('done', {
            type: 'userMessage',
            id: transcriptIds.prompt(prefix, entry?.uuid) ?? nextId(),
            content: [{ type: 'text', text }],
          });
        }
        continue;
      }
      if (!Array.isArray(content)) continue;
      const texts: string[] = [];
      const pasted: Record<string, unknown>[] = [];
      const at = entryTime(entry);
      for (const part of content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          const text = part.text.trim();
          if (text && !SYNTHETIC_USER.test(text)) texts.push(text);
        } else if (part?.type === 'image') {
          const image = userImagePart(part, pasted.length, at);
          if (image) pasted.push(image);
        } else if (part?.type === 'tool_result' && part.tool_use_id) {
          const meta = cursor.pending.get(part.tool_use_id);
          if (!meta) {
            // Opened before our window — leave the row be, but still show what it saw.
            for (const image of toolResultImages(part.content, undefined, at, toolImageIds(prefix, part.tool_use_id, nextId))) push('done', image);
            continue;
          }
          cursor.pending.delete(part.tool_use_id);
          const failed = part.is_error === true;
          const status = failed ? 'failed' : 'completed';
          const output = oneLineText(part.content).slice(0, 8000);
          if (meta.itemType === 'commandExecution') {
            Object.assign(meta.item, {
              status,
              aggregatedOutput: output,
              exitCode: failed ? 1 : 0,
            });
          } else if (meta.itemType === 'fileChange') {
            Object.assign(meta.item, { status });
          } else {
            Object.assign(meta.item, { status, result: { content: output.slice(0, 2000) } });
          }
          push('close', meta.item);
          if (!failed) for (const image of toolResultImages(part.content, meta, at, toolImageIds(prefix, part.tool_use_id, nextId))) push('done', image);
        }
      }
      if (texts.length || pasted.length) {
        push('done', {
          type: 'userMessage',
          id: transcriptIds.prompt(prefix, entry?.uuid) ?? nextId(),
          content: [...(texts.length ? [{ type: 'text', text: texts.join('\n') }] : []), ...pasted],
        });
      }
      continue;
    }

    if (entry?.type !== 'assistant' || metaRow(entry) === 'hidden') continue;
    const blocks = Array.isArray(message.content)
      ? message.content
      : typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : [];
    // One entry per content block, in order: counting the entries of one API
    // message gives each block its index there — the live stream's index.
    const messageId = typeof message.id === 'string' && message.id ? message.id : null;
    let inEntry = 0;
    for (const block of blocks) {
      const blockId = messageId
        ? transcriptIds.block(prefix, messageId, nextBlockIndex(cursor.blocks ??= new Map(), messageId))
        : transcriptIds.entryBlock(prefix, entry?.uuid, inEntry);
      inEntry += 1;
      if (block?.type === 'text') {
        if (typeof block.text === 'string' && block.text) {
          push('done', { type: 'agentMessage', id: blockId ?? nextId(), text: block.text });
        }
      } else if (block?.type === 'thinking') {
        if (typeof block.thinking === 'string' && block.thinking) {
          push('done', { type: 'reasoning', id: blockId ?? nextId(), content: [block.thinking] });
        }
      } else if (block?.type === 'tool_use' && block.id) {
        const meta = toolItemFor(transcriptIds.tool(prefix, block.id) ?? blockId ?? nextId(), block.name ?? 'tool', block.input ?? {});
        cursor.pending.set(block.id, meta);
        // Same reference on purpose: the later tool_result patches this object,
        // which is how a hydrated snapshot ends up showing final tool status.
        push('open', meta.item);
      }
    }
  }
  if (!settle) return events;
  const kept = new Set(settleInlineImages(events.map((event) => event.item)));
  return events.filter((event) => kept.has(event.item));
}

// ------------------------------------------------------------ queued prompts

/**
 * A prompt typed while a turn runs is absorbed into that turn at its next tool boundary and
 * recorded only as a `queued_command` attachment, never as a user row (Claude Code 2.1.2xx; 22 %
 * of the human prompts in the owner's recent sessions). The live tail ignored it, so its echo was
 * never matched, and Agent SDK 0.3.247 leaves it out of `getSessionMessages`, so a re-hydration
 * lost it. Read it as the user row Agent SDK 0.3.310 makes of one (uuid = its `source_uuid`), so
 * the live tail and every hydration show it at the same place and under the same mapper id.
 * `isMeta` attachments stay hidden, as the SDK hides them.
 */
export function queuedPromptRow(entry: any): Record<string, unknown> | null {
  const attachment = entry?.type === 'attachment' ? entry.attachment : null;
  if (attachment?.type !== 'queued_command' || attachment.isMeta === true) return null;
  const prompt = attachment.prompt;
  if (typeof prompt !== 'string' && !Array.isArray(prompt)) return null;
  const uuid = typeof attachment.source_uuid === 'string' && attachment.source_uuid ? attachment.source_uuid : entry.uuid;
  if (typeof uuid !== 'string' || !uuid) return null;
  return {
    type: 'user', uuid, parentUuid: entry.parentUuid ?? null, timestamp: entry.timestamp, isQueuedCommand: true,
    ...(attachment.origin ? { origin: attachment.origin } : {}),
    message: { role: 'user', content: prompt },
  };
}

/** [mapEntries], one transcript entry at a time, each event paired with the entry it came from. */
function mapTranscriptRows(prefix: string, cursor: Cursor, entries: any[], settle = true): Array<MapEvent & { entry: any }> {
  const events: Array<MapEvent & { entry: any }> = [];
  for (const raw of entries) {
    const entry = queuedPromptRow(raw) ?? raw;
    for (const event of mapEntries(prefix, cursor, [entry], settle)) events.push({ ...event, entry });
  }
  return events;
}

/** How much of a transcript's end is searched for queued prompts the SDK left out (the hydration window). */
const QUEUED_PROMPT_SCAN_BYTES = 8 * 1024 * 1024;

/**
 * The SDK's chain with every queued prompt it left out put back after the first ancestor that is
 * shown. Agent SDK 0.3.247 (the lockfile's) drops them all; 0.3.310 returns them itself, and then
 * this changes nothing. Exported for fixtures.
 */
export async function withQueuedPrompts(entries: any[], file: string | null): Promise<any[]> {
  if (!file || !entries.length) return entries;
  let raw: Buffer;
  try { raw = await readTailBuffer(file, QUEUED_PROMPT_SCAN_BYTES); } catch { return entries; }
  const needle = Buffer.from('"queued_command"');
  const known = new Set(entries.map(entryKey).filter((key): key is string => key !== null));
  const queued = new Map<string, { entry: any; row: Record<string, unknown> }>();
  const missing: Array<{ entry: any; row: Record<string, unknown> }> = [];
  for (let at = raw.indexOf(needle); at >= 0;) {
    const start = raw.lastIndexOf(10, at) + 1;
    const newline = raw.indexOf(10, at);
    let entry: any = null;
    try { entry = JSON.parse(raw.toString('utf8', start, newline < 0 ? raw.length : newline)); } catch { /* a torn line */ }
    const row = queuedPromptRow(entry);
    if (row && typeof entry.uuid === 'string') {
      queued.set(entry.uuid, { entry, row });
      if (!known.has(row.uuid as string)) missing.push({ entry, row });
    }
    at = newline < 0 ? -1 : raw.indexOf(needle, newline);
  }
  if (!missing.length) return entries;
  const missingKeys = new Set(missing.map(({ row }) => row.uuid as string));
  const after = new Map<string, Record<string, unknown>[]>();
  for (const { entry, row } of missing) {
    let parent: unknown = entry.parentUuid;
    let anchor: string | null = null;
    for (let hops = 0; typeof parent === 'string' && hops < 64; hops++) {
      if (known.has(parent)) { anchor = parent; break; }
      const up = queued.get(parent);
      if (!up) break;
      const upKey = up.row.uuid as string;
      if (known.has(upKey) || missingKeys.has(upKey)) { anchor = upKey; break; }
      parent = up.entry.parentUuid;
    }
    if (!anchor) continue; // its place in the chain is unknown: leave it out rather than guess
    after.set(anchor, [...(after.get(anchor) ?? []), row]);
  }
  if (!after.size) return entries;
  const result: any[] = [];
  const placed = new Set<string>();
  const place = (entry: any): void => {
    result.push(entry);
    const key = entryKey(entry);
    if (!key || placed.has(key)) return;
    placed.add(key);
    for (const next of after.get(key) ?? []) place(next);
  };
  for (const entry of entries) place(entry);
  return result;
}

/** The last `bytes` of a file, from a line boundary when cut. */
async function readTailBuffer(file: string, bytes: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const raw = buffer.subarray(0, bytesRead);
    return start > 0 ? raw.subarray(raw.indexOf(10) + 1) : raw;
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------- hydration

export type Hydrated = {
  items: Record<string, unknown>[];
  cwd: string | null;
  title: string | null;
  messageCount: number;
};

/** How much history a phone can actually scroll — the tail wins. */
const MAX_ITEMS = 800;

/**
 * Where a thread's live tail continues: mapper state (ids, open tools), the
 * byte offset of the next unread transcript byte, a torn last line, and the
 * row uuids already shown. A hydration records it; every watch poll moves it
 * forward. A watch re-armed after it stopped (lease out, evicted, helm
 * re-resume) continues from here — it never replays history under new ids.
 */
type LiveTurnNotice = { id: string; replyAt: number; notified: boolean; failed?: boolean };
type Handoff = {
  at: number; count: number; cursor: Cursor; bytes: number; remainder: string; seen: Set<string>; notice?: LiveTurnNotice;
  /** AskUserQuestion calls still open at `bytes` (see trackAsks); absent until known. */
  asks?: Map<string, LiveAsk>;
};
const handoff = new Map<string, Handoff>();
const MAX_HANDOFFS = 64;

function rememberHandoff(threadId: string, value: Handoff): void {
  handoff.delete(threadId);
  handoff.set(threadId, value);
  while (handoff.size > MAX_HANDOFFS) handoff.delete(handoff.keys().next().value as string);
}

/** Whether a live tail of this thread has a place to continue from. */
export function hasHandoff(threadId: string): boolean {
  return handoff.has(threadId);
}

export async function hydrateSession(threadId: string, sessionId: string): Promise<Hydrated | null> {
  const watch = watches.get(threadId);
  if (watch?.polling) await watch.polling;
  if (watch) watch.paused = true;
  try { return await hydrateSessionSnapshot(threadId, sessionId); }
  finally {
    if (watch) { watch.paused = false; if (watches.get(threadId) === watch) scheduleWatch(watch, 0); }
  }
}

async function hydrateSessionSnapshot(threadId: string, sessionId: string): Promise<Hydrated | null> {
  let entries: any[];
  ensureSharedTranscript(sessionId);
  // The transcript's size before the parse: the live tail starts here, and rows that land between
  // this stat and the parse are recognised by uuid instead of being shown twice.
  let bytes = 0;
  let file: string | null = null;
  try { file = findTranscript(sessionId); if (file) bytes = statSync(file).size; } catch { /* no file yet */ }
  try {
    entries = (await getSessionMessages(sessionId)) as any[];
  } catch {
    return null; // no transcript on disk — a brand-new tiller thread
  }
  // Read off the chain itself: a queued prompt folded in below is not a turn the human started.
  const asks = new Map<string, LiveAsk>();
  trackAsks(asks, entries);
  entries = await withQueuedPrompts(entries, file);

  const cursor: Cursor = { seq: 0, pending: new Map() };
  let items: Record<string, unknown>[] = [];
  const userRows: Array<{ item: Record<string, unknown>; entry: any }> = [];
  for (const { phase, item, entry } of mapTranscriptRows(threadId, cursor, entries, false)) {
    if (phase === 'close') continue; // close patched the object in place
    if (phase === 'done' && item.type === 'userMessage') userRows.push({ item, entry });
    items.push(item);
  }
  // The helm's own writes come back as their echoes, however this snapshot was reached — newest row
  // first, which is where a write still waiting for its row finds it.
  const now = Date.now();
  for (const { item, entry } of userRows.reverse()) foldEcho(threadId, item, entryKey(entry), entryTime(entry), now, true);
  const elided = items.length > MAX_ITEMS;
  if (elided) items = items.slice(-MAX_ITEMS);
  // Images get their paths only for the rows a client will be shown.
  items = settleInlineImages(items);
  if (elided) {
    items.unshift({
      type: 'tiller/sys',
      id: `${threadId}-h0`,
      kind: 'elided',
    });
  }

  let cwd: string | null = null;
  let title: string | null = null;
  try {
    // The memoised listing: a fresh one re-parsed 1,276 transcripts per open.
    const info = await cachedSessionRow(sessionId);
    if (info) {
      cwd = typeof info.cwd === 'string' ? info.cwd : null;
      title = String(info.customTitle ?? info.summary ?? info.firstPrompt ?? '').slice(0, 96) || null;
    }
  } catch {
    /* metadata is a nicety */
  }

  try {
    const errText = await tailApiError(sessionId);
    if (errText) {
      items.push({ type: 'tiller/sys', id: `${threadId}-herr`, kind: 'error', text: errText });
    }
  } catch {
    /* strictly a nicety */
  }

  // An inventory notification watch may have started without history. Adopt
  // this snapshot's mapper IDs before streaming further tool results.
  const snapshot: Handoff = {
    at: Date.now(), count: entries.length, cursor, bytes, remainder: '',
    seen: new Set(entries.slice(-400).map(e => typeof e?.uuid === 'string' ? e.uuid : '').filter(Boolean)),
    notice: watches.get(threadId)?.notice,
    asks,
  };
  rememberHandoff(threadId, snapshot);
  const watch = watches.get(threadId);
  if (watch) {
    watch.cursor = cursor; watch.count = entries.length; watch.offset = bytes;
    watch.remainder = ''; watch.seen = snapshot.seen;
    // A watch is a live session: what this snapshot shows still open is a question on its screen.
    watch.asks = new Map(asks); watch.asksReady = true;
    syncAsks(watch);
  }
  return { items, cwd, title, messageCount: entries.length };
}

/** The last `bytes` of a file as UTF-8, starting at a line boundary when cut. */
async function readTail(file: string, bytes: number): Promise<string> {
  const size = (await stat(file)).size;
  const start = Math.max(0, size - bytes);
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    let raw = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) raw = raw.slice(raw.indexOf('\n') + 1);
    return raw;
  } finally {
    await handle.close();
  }
}

/** The SDK's message chain silently drops `isApiErrorMessage` entries, so a
    session that DIED on an API error hydrates as if it just stopped mid-air.
    Probe the raw jsonl tail (64 KB, never the whole multi-MB file) for that
    one case — an API error with no later assistant reply — and nothing else. */
async function tailApiError(sessionId: string): Promise<string | null> {
  const file = findTranscript(sessionId);
  if (!file) return null;
  const lines = (await readTail(file, 65_536)).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // torn first line of the tail window
    }
    if (entry?.type !== 'assistant' || entry?.parent_tool_use_id) continue;
    if (entry?.isApiErrorMessage !== true) return null; // a later good reply supersedes
    const content = entry?.message?.content;
    const text = Array.isArray(content)
      ? content
          .filter((b: any) => b?.type === 'text')
          .map((b: any) => String(b.text ?? ''))
          .join('\n')
      : typeof content === 'string'
        ? content
        : '';
    return text.trim() || 'session ended on an API error';
  }
  return null;
}

/** The model named on a transcript row, or null for non-assistant/synthetic rows. */
function modelOfEntry(entry: any): string | null {
  if (entry?.type !== 'assistant' || entry?.parent_tool_use_id) return null;
  const model = entry?.message?.model;
  return typeof model === 'string' && model.trim() && !/^<.*>$/.test(model.trim()) ? model.trim() : null;
}

/** Newest assistant model in a batch of resolved transcript entries. */
export function modelFromEntries(entries: any[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const model = modelOfEntry(entries[i]);
    if (model) return model;
  }
  return null;
}

/** Newest assistant model in a raw jsonl tail (torn first line tolerated). */
export function modelFromTranscriptTail(raw: string): string | null {
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    const model = modelOfEntry(entry);
    if (model) return model;
  }
  return null;
}

/** The human's text on a transcript user row, or null (tool results, CLI-injected strings). */
function promptOfEntry(entry: any): string | null {
  if (entry?.type !== 'user' || entry?.parent_tool_use_id || entry?.isMeta === true) return null;
  const content = entry?.message?.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
      .map((part: any) => part.text)
      .join('\n');
  }
  text = text.trim();
  return text && !SYNTHETIC_USER.test(text) ? text : null;
}

export const LAST_PROMPT_MAX = 120;

/** First line of the newest real user prompt in a raw jsonl tail, ≤ 120 chars. */
export function lastPromptFromTranscriptTail(raw: string): string | null {
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    const text = promptOfEntry(entry);
    if (!text) continue;
    const first = text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
    return first.length > LAST_PROMPT_MAX ? `${first.slice(0, LAST_PROMPT_MAX - 1)}…` : first;
  }
  return null;
}

export type SessionTail = { model: string | null; lastPrompt: string | null };

type TailScan = SessionTail & {
  /** Bytes of the file already scanned (ends on a newline). */
  scannedTo: number;
  mtimeMs: number;
};

/** Newest-first scan of complete jsonl lines for the two facts we want. */
function scanLines(raw: string, into: SessionTail): void {
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0 && (!into.model || !into.lastPrompt); i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!into.model) into.model = modelOfEntry(entry);
    if (!into.lastPrompt) {
      const text = promptOfEntry(entry);
      if (text) {
        const first = text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
        into.lastPrompt = first.length > LAST_PROMPT_MAX ? `${first.slice(0, LAST_PROMPT_MAX - 1)}…` : first;
      }
    }
  }
}

const TAIL_CHUNK = 262_144;
export const TAIL_SCAN_MAX = 8 * 1024 * 1024;
const tailMemo = new Map<string, TailScan>();

/**
 * Scan a transcript for its newest model and human prompt. First time:
 * backwards in 256 KB chunks until both are known (or 8 MB is behind us —
 * long tool-output runs bury the last prompt). Afterwards only the bytes
 * appended since the previous scan are read, so a busy session costs its
 * delta per refresh, never the file. Exported for fixtures.
 */
export async function scanTranscriptTail(file: string, previous?: TailScan): Promise<TailScan> {
  const s = await stat(file);
  const size = s.size;
  const handle = await open(file, 'r');
  try {
    const readRange = async (from: number, to: number): Promise<string> => {
      const buffer = Buffer.alloc(Math.max(0, to - from));
      if (!buffer.length) return '';
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
      return buffer.subarray(0, bytesRead).toString('utf8');
    };
    // The last complete line ends at the final newline; a line still being
    // written is left for the next scan.
    const completeTo = async (): Promise<number> => {
      const probe = await readRange(Math.max(0, size - 4096), size);
      const nl = probe.lastIndexOf('\n');
      return nl < 0 ? Math.max(0, size - 4096) : size - Buffer.byteLength(probe.slice(nl + 1), 'utf8');
    };
    if (previous && size >= previous.scannedTo && previous.mtimeMs <= s.mtimeMs && previous.scannedTo > 0) {
      const end = await completeTo();
      if (end <= previous.scannedTo) return { ...previous, mtimeMs: s.mtimeMs };
      const fresh: SessionTail = { model: null, lastPrompt: null };
      scanLines(await readRange(previous.scannedTo, end), fresh);
      return {
        model: fresh.model ?? previous.model,
        lastPrompt: fresh.lastPrompt ?? previous.lastPrompt,
        scannedTo: end,
        mtimeMs: s.mtimeMs,
      };
    }
    const end = await completeTo();
    const found: SessionTail = { model: null, lastPrompt: null };
    let to = end;
    let carry = '';
    while (to > 0 && (!found.model || !found.lastPrompt) && end - to < TAIL_SCAN_MAX) {
      const from = Math.max(0, to - TAIL_CHUNK);
      let chunk = await readRange(from, to) + carry;
      if (from > 0) {
        // The first line is torn unless we started at byte 0: carry it back.
        const nl = chunk.indexOf('\n');
        carry = chunk.slice(0, nl + 1);
        chunk = chunk.slice(nl + 1);
      } else {
        carry = '';
      }
      scanLines(chunk, found);
      to = from;
    }
    return { ...found, scannedTo: end, mtimeMs: s.mtimeMs };
  } finally {
    await handle.close();
  }
}

/**
 * What a session's transcript says right now: the model actually replying
 * and the last human prompt (first line, ≤ 120 chars). One `stat` per call
 * on an unchanged file; the appended delta otherwise. Falls back to the
 * memoised listing's summary when the transcript's scanned window holds no
 * human prompt at all.
 */
export async function sessionTail(sessionId: string): Promise<SessionTail> {
  const file = findTranscript(sessionId);
  if (!file) return { model: null, lastPrompt: null };
  let value: TailScan;
  try {
    const memo = tailMemo.get(file);
    if (memo) {
      const s = await stat(file);
      value = s.size === memo.scannedTo && s.mtimeMs === memo.mtimeMs ? memo : await scanTranscriptTail(file, memo);
    } else {
      value = await scanTranscriptTail(file);
    }
  } catch {
    return { model: null, lastPrompt: null };
  }
  tailMemo.set(file, value);
  if (tailMemo.size > 64) {
    for (const key of tailMemo.keys()) { if (tailMemo.size <= 64) break; tailMemo.delete(key); }
  }
  let lastPrompt = value.lastPrompt;
  if (!lastPrompt) {
    const row = await cachedSessionRow(sessionId).catch(() => null);
    const summary = String(row?.summary ?? row?.firstPrompt ?? '').split('\n')[0].trim();
    if (summary) lastPrompt = summary.length > LAST_PROMPT_MAX ? `${summary.slice(0, LAST_PROMPT_MAX - 1)}…` : summary;
  }
  return { model: value.model, lastPrompt };
}

/**
 * The model a session is actually running, read from the newest reply in its
 * transcript. The helm used to stamp every laptop session with one configured
 * label ("Opus 5" for all), which was wrong the moment a wrapper picked another
 * model. Tail only: the file can be many MB and the last reply is what counts.
 */
export async function sessionModel(sessionId: string): Promise<string | null> {
  return (await sessionTail(sessionId)).model;
}

// ------------------------------------------------------------- live watching

type WatchDeps = {
  /** The SDK's resolved message chain, from `offset` (hydration only; the live tail no longer uses it). */
  read: (sessionId: string, offset?: number) => Promise<any[]>;
  /** Whether the session is still live in another process. */
  isLive: (bin: string, sessionId: string) => Promise<boolean>;
  state?: (bin: string, sessionId: string) => Promise<string | null>;
  /** Transcript locator (`findTranscript` in production). */
  locate: (sessionId: string) => string | null;
  /** The bytes appended to the transcript since `from` (at most [MAX_APPEND_READ]) and where the next read starts. */
  readAppended: (file: string, from: number) => Promise<{ text: string; next: number }>;
  /** Fixture-only: the pane a question answer drives (production revalidates the registry and tmux, see withClaudePane). */
  pane?: LiveTarget['drive'];
};

/** One poll reads at most this much of a transcript that grew; the rest comes on the next tick. */
const MAX_APPEND_READ = 4 * 1024 * 1024;

async function readAppendedBytes(file: string, from: number): Promise<{ text: string; next: number }> {
  const handle = await open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    if (size <= from) return { text: '', next: size };
    const length = Math.min(size - from, MAX_APPEND_READ);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, from);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), next: from + bytesRead };
  } finally {
    await handle.close();
  }
}

/**
 * JSONL rows out of an appended chunk. The last line may still be mid-write, so it is handed back
 * as `remainder` and prefixed to the next chunk; a line that is not JSON (Claude Code never writes
 * one, but a torn write could) is dropped rather than ending the watch.
 */
export function splitJsonlChunk(remainder: string, text: string): { entries: any[]; remainder: string } {
  const lines = (remainder + text).split('\n');
  const rest = lines.pop() ?? '';
  const entries: any[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { entries.push(JSON.parse(trimmed)); } catch { /* torn or foreign line */ }
  }
  return { entries, remainder: rest };
}

const watchDefaults: WatchDeps = {
  read: (sessionId, offset) => { ensureSharedTranscript(sessionId); return getSessionMessages(sessionId, offset === undefined ? undefined : { offset }) as Promise<any[]>; },
  isLive: async (bin, sessionId) => (await liveSessionMap(bin)).has(sessionId),
  state: async (bin, sessionId) => (await liveSessionMap(bin)).get(sessionId)?.state ?? null,
  locate: (sessionId) => findTranscript(sessionId),
  readAppended: readAppendedBytes,
};

type Watch = {
  threadId: string;
  sessionId: string;
  onModel?: (model: string) => void;
  bin: string;
  deps: WatchDeps;
  /** Entries the SDK chain had delivered before the tail took over (kept for the hand-off record). */
  count: number;
  /**
   * Byte offset of the next unread transcript byte; -1 until the baseline is taken. The tail reads
   * only what was appended (2026-09-20: the SDK re-parsed the whole multi-MB file on every poll —
   * ~30 % of a core and an 800 MB heap on the laptop).
   */
  offset: number;
  /** A trailing partial line from the last read. */
  remainder: string;
  /** Entry uuids hydration already delivered; rows appended while it parsed are not shown twice. */
  seen: Set<string>;
  cursor: Cursor;
  notice?: LiveTurnNotice;
  emit: (method: string, params: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
  /** Last time somebody opened, polled or wrote to the thread: eviction order. */
  touchedAt: number;
  /** The watch ends when nobody touched the thread and no row arrived until then. */
  leaseUntil: number;
  /** The poll in flight, if any (one at a time). */
  polling: Promise<void> | null;
  paused: boolean;
  background: boolean;
  /** Stopped for good (taken over, archived): its cursor must not be kept. */
  forgotten: boolean;
  /** Transcript file and its size at the last read; unchanged size = nothing to parse. */
  file: string | null;
  lastSize: number;
  /** Poll every second until this instant (after a write), then every 5 s. */
  burstUntil: number;
  fileWatcher: FSWatcher | null;
  fileDebounce: ReturnType<typeof setTimeout> | null;
  /** AskUserQuestion calls the session is parked on (tool_use id → questions), mirrored into the clarify dock. */
  asks: Map<string, LiveAsk>;
  /** False until the open calls are known: a watch armed without a hand-off reads the transcript tail once. */
  asksReady: boolean;
};

/** `<config home>/projects/<slug>/<sessionId>.jsonl` across every Claude config home. */
export function findTranscript(sessionId: string, home = homedir()): string | null {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return null;
  for (const root of registrySearchRoots(home)) {
    const projects = join(dirname(root), 'projects');
    let dirs: string[];
    try { dirs = readdirSync(projects); } catch { continue; }
    for (const dir of dirs) {
      const candidate = join(projects, dir, `${sessionId}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The SDK reads transcripts only under `~/.claude/projects`. Wrapper homes (claude-bedrock, fable, …)
 * link their sessions into it at wrapper LAUNCH, so a session started after that launch stays
 * invisible to `getSessionMessages` until the next wrapper starts — the phone then opens an empty
 * transcript (device 2026-09-20 16:10). Link it on demand, exactly as the wrapper would.
 */
export function ensureSharedTranscript(sessionId: string, home = homedir()): string | null {
  const found = findTranscript(sessionId, home);
  if (!found) return null;
  const main = join(home, '.claude', 'projects');
  const slug = basename(dirname(found));
  const target = join(main, slug, `${sessionId}.jsonl`);
  if (found === target || existsSync(target)) return found;
  try {
    mkdirSync(join(main, slug), { recursive: true });
    symlinkSync(found, target);
  } catch {
    /* best effort: the SDK path simply stays empty */
  }
  return found;
}

const watches = new Map<string, Watch>();
/** Live tails at once. An idle watch costs a stat every five seconds. */
export const MAX_WATCHES = 8;
/**
 * A watch is leased, not timed: every open, status check or write renews it,
 * and so does every row the session writes, so a thread somebody is reading
 * keeps streaming for as long as it is busy. (A 30-minute TTL from the first
 * open stopped long sessions silently, review 2026-10-10 F4.) It lapses after
 * this long with neither; a later open continues from the saved cursor.
 */
export const WATCH_LEASE_MS = 2 * 60 * 60_000;
export const WATCH_INTERVAL_MS = 5000;
export const WATCH_BURST_INTERVAL_MS = 1000;
export const WATCH_BURST_MS = 10_000;

function touchWatch(watch: Watch, now = Date.now()): void {
  watch.touchedAt = now;
  watch.leaseUntil = Math.max(watch.leaseUntil, now + WATCH_LEASE_MS);
}

/** Keep the watch's cursor, so whoever arms this thread next continues from it. */
function saveWatch(watch: Watch): void {
  if (watch.forgotten || watch.offset < 0) return;
  const current = watches.get(watch.threadId);
  if (current && current !== watch) return; // a newer watch of the thread owns the cursor now
  rememberHandoff(watch.threadId, {
    at: Date.now(), count: watch.count, cursor: watch.cursor, bytes: watch.offset, remainder: watch.remainder, seen: watch.seen, notice: watch.notice,
    ...(watch.asksReady ? { asks: watch.asks } : {}),
  });
}

/**
 * End a thread's live tail. Its cursor is kept for the next watch unless
 * `forget` — when Tiller itself takes the session over, the engine's own
 * stream supersedes the tail and a later watch must start at the end.
 */
export function stopWatch(threadId: string, opts: { forget?: boolean; keepQuestions?: boolean } = {}): void {
  if (opts.forget) handoff.delete(threadId);
  // Taken over or archived: no terminal waits on its questions any more. A background lease the
  // inventory let go of keeps its cards; the session may still be parked on them.
  if (opts.forget && !opts.keepQuestions) liveQuestions.drop(threadId);
  const watch = watches.get(threadId);
  if (!watch) return;
  if (watch.timer) clearTimeout(watch.timer);
  watch.timer = null;
  if (watch.fileDebounce) clearTimeout(watch.fileDebounce);
  watch.fileDebounce = null;
  watch.fileWatcher?.close();
  watch.fileWatcher = null;
  watches.delete(threadId);
  if (opts.forget) watch.forgotten = true;
  else saveWatch(watch);
}

/** Keep only the inventory-selected background leases; explicit opens retain theirs. */
export function retainBackgroundWatches(ids: ReadonlySet<string>): void {
  for (const watch of watches.values()) {
    if (watch.background && !ids.has(watch.threadId)) stopWatch(watch.threadId, { forget: true, keepQuestions: true });
  }
}

export function hasWatch(threadId: string): boolean {
  return watches.has(threadId);
}

function scheduleWatch(watch: Watch, delayMs?: number): void {
  if (watches.get(watch.threadId) !== watch) return;
  if (watch.timer) clearTimeout(watch.timer);
  const delay = delayMs ?? (Date.now() < watch.burstUntil ? WATCH_BURST_INTERVAL_MS : WATCH_INTERVAL_MS);
  watch.timer = setTimeout(() => {
    watch.timer = null;
    void poll(watch).finally(() => {
      if (watches.get(watch.threadId) === watch && !watch.timer) scheduleWatch(watch);
    });
  }, delay);
}

/** After a write: poll now and every second for ten seconds. False when nothing watches the thread. */
export function kickWatch(threadId: string, burstMs = WATCH_BURST_MS): boolean {
  const watch = watches.get(threadId);
  if (!watch) return false;
  touchWatch(watch);
  watch.burstUntil = Date.now() + burstMs;
  scheduleWatch(watch, 0);
  return true;
}

/**
 * Read everything the transcript holds right now: wait out a poll already in
 * flight (it may have looked before the newest rows), then run one more. A
 * re-read of the thread calls this so its answer includes the rows written
 * since the last tick. False when nothing watches the thread (any more).
 */
export async function catchUpWatch(threadId: string): Promise<boolean> {
  const watch = watches.get(threadId);
  if (!watch) return false;
  if (watch.polling) await watch.polling;
  if (watches.get(threadId) === watch) await poll(watch);
  return watches.has(threadId);
}

/** Run one complete poll (fixtures); the schedule is untouched. */
export const pollWatchNow = catchUpWatch;

/** Whether the watch is in its post-write one-second burst. */
export function watchBursting(threadId: string, now = Date.now()): boolean {
  const watch = watches.get(threadId);
  return Boolean(watch && now < watch.burstUntil);
}

/** Follow the transcript file itself: an append triggers a poll within ~100 ms. */
function armFileWatch(watch: Watch): void {
  if (watch.fileWatcher || !watch.file) return;
  try {
    const watcher = fsWatch(watch.file, { persistent: false }, () => {
      if (watch.fileDebounce) return;
      watch.fileDebounce = setTimeout(() => {
        watch.fileDebounce = null;
        scheduleWatch(watch, 0);
      }, 100);
      watch.fileDebounce.unref?.();
    });
    watcher.on('error', () => {
      watcher.close();
      if (watch.fileWatcher === watcher) watch.fileWatcher = null;
    });
    watch.fileWatcher = watcher;
  } catch {
    /* the interval remains the fallback */
  }
}

/**
 * Follow a session that is live in another process: read the transcript past
 * what was already delivered and emit new rows as items. Armed by an open, a
 * status check or a write; arming an existing watch renews its lease. The
 * tail starts where the thread's last hydration or watch left off, else at
 * the transcript's size when armed (a session with no transcript yet starts
 * at zero), and polls at once — rows written before the first tick are not
 * lost. Ends itself when the session stops being live (announcing it, so the
 * client can lift read-only), when its lease lapses, or when newer threads
 * need the slot; a re-open continues from the saved cursor.
 */
export function watchSession(opts: {
  threadId: string;
  sessionId: string;
  bin: string;
  emit: (method: string, params: unknown) => void;
  /** A live session's newest reply names its model; report changes here. */
  onModel?: (model: string) => void;
  /** Background inventory monitoring does not count as an explicit thread open. */
  background?: boolean;
  /** Fixture-only overrides; production reads the SDK and the registry. */
  deps?: Partial<WatchDeps>;
}): void {
  const existing = watches.get(opts.threadId);
  if (existing) {
    if (!opts.background) { existing.background = false; touchWatch(existing); }
    return;
  }

  // The least recently opened thread yields its slot; its cursor is kept.
  if (watches.size >= MAX_WATCHES) {
    const idlest = [...watches.values()].filter(watch => !opts.background || watch.background).sort((a, b) => a.touchedAt - b.touchedAt)[0];
    if (idlest) stopWatch(idlest.threadId);
    else return;
  }

  const primed = handoff.get(opts.threadId);
  const deps: WatchDeps = { ...watchDefaults, ...opts.deps };
  if (opts.deps?.isLive && !opts.deps.state) deps.state = undefined;
  const file = deps.locate(opts.sessionId);
  let offset = primed?.bytes ?? -1;
  if (!primed) {
    // Baseline now, not at the first tick: what is written from here on is new.
    try { offset = file ? statSync(file).size : 0; } catch { offset = 0; }
  }
  const now = Date.now();
  const watch: Watch = {
    threadId: opts.threadId,
    sessionId: opts.sessionId,
    bin: opts.bin,
    emit: opts.emit,
    onModel: opts.onModel,
    deps,
    count: primed?.count ?? -1,
    offset,
    remainder: primed?.remainder ?? '',
    seen: primed?.seen ?? new Set(),
    cursor: primed?.cursor ?? { seq: 100_000, pending: new Map() },
    notice: primed?.notice,
    touchedAt: now,
    leaseUntil: now + WATCH_LEASE_MS,
    polling: null,
    paused: false,
    background: Boolean(opts.background),
    forgotten: false,
    file,
    lastSize: -1,
    burstUntil: 0,
    timer: null,
    fileWatcher: null,
    fileDebounce: null,
    asks: new Map(primed?.asks ?? []),
    asksReady: Boolean(primed?.asks),
  };
  watches.set(opts.threadId, watch);
  if (watch.asksReady) syncAsks(watch);
  armFileWatch(watch);
  scheduleWatch(watch, 0);
}

function poll(watch: Watch): Promise<void> {
  if (watch.paused) return Promise.resolve();
  if (watch.polling) return watch.polling;
  const run = pollOnce(watch).finally(() => {
    if (watch.polling === run) watch.polling = null;
    saveWatch(watch); // the next arming continues exactly here
  });
  watch.polling = run;
  return run;
}

function emitWatchCompletion(watch: Watch, status: 'completed' | 'failed' | 'interrupted'): void {
  if (!watch.notice || watch.notice.notified) return;
  watch.notice.notified = true;
  watch.emit('turn/completed', { threadId: watch.threadId, turn: { id: watch.notice.id, status } });
}

function watchTurnNotices(watch: Watch, entries: any[]): void {
  for (const entry of entries) {
    if (entry?.parent_tool_use_id) continue;
    const message = entry?.message ?? {};
    const content = message.content;
    const blocks = Array.isArray(content) ? content : [];
    const userText = typeof content === 'string' ? content : blocks.filter((part: any) => part?.type === 'text').map((part: any) => part.text ?? '').join('\n');
    if (entry.type === 'user' && !entry.isMeta && userText.trim() && !SYNTHETIC_USER.test(userText.trim())) {
      watch.notice = { id: entry.uuid ?? `${watch.threadId}-turn-${watch.count}`, replyAt: 0, notified: false };
    }
    if (entry.type === 'assistant') {
      watch.notice ??= { id: message.id ?? entry.uuid ?? `${watch.threadId}-turn-${watch.count}`, replyAt: 0, notified: false };
      if (blocks.some((block: any) => block.type === 'text' && block.text)) {
        watch.notice.replyAt = Date.now();
        watch.notice.failed = entry.isApiErrorMessage === true;
      }
      for (const block of blocks) if (block?.type === 'tool_use' && block.name === 'AskUserQuestion' && !parseAskUserQuestion(block.input)) {
        // A question the dock cannot render still needs the human: the push says so.
        watch.emit('tiller/inputRequested', { threadId: watch.threadId, id: block.id ?? entry.uuid });
      }
      if (!entry.isApiErrorMessage && ['end_turn', 'stop_sequence'].includes(message.stop_reason)) emitWatchCompletion(watch, 'completed');
    }
    if (entry.type === 'result') {
      watch.notice ??= { id: entry.uuid ?? `${watch.threadId}-turn-${watch.count}`, replyAt: 0, notified: false };
      emitWatchCompletion(watch, resultStatus(entry));
    }
  }
  trackAsks(watch.asks, entries);
  if (watch.asksReady) syncAsks(watch);
}

// ---------------------------------------------------- questions in the dock

/** How far back an armed watch looks for a question the session was already parked on. */
const ASK_SCAN_BYTES = 1024 * 1024;

/**
 * AskUserQuestion calls still waiting on the human, kept current row by row:
 * a tool_use opens one; its tool_result closes it — answered, declined, or
 * refused by the CLI's own input check (2.1.282 answers a malformed call with
 * an immediate `InputValidationError` result); and a real prompt after it means
 * the conversation went on without it (a dangling call from a killed process).
 */
export function trackAsks(asks: Map<string, LiveAsk>, entries: readonly any[]): void {
  for (const entry of entries) {
    if (entry?.parent_tool_use_id || entry?.isSidechain === true) continue;
    const content = entry?.message?.content;
    if (entry?.type === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (block?.type !== 'tool_use' || block.name !== 'AskUserQuestion' || typeof block.id !== 'string' || !block.id) continue;
        const questions = parseAskUserQuestion(block.input);
        if (questions) asks.set(block.id, { id: block.id, questions });
      }
    } else if (entry?.type === 'user') {
      const parts = Array.isArray(content) ? content : [];
      for (const part of parts) if (part?.type === 'tool_result' && typeof part.tool_use_id === 'string') asks.delete(part.tool_use_id);
      const words = (typeof content === 'string' ? content : parts.filter((part: any) => part?.type === 'text').map((part: any) => part.text ?? '').join('\n')).trim();
      if (!entry.isMeta && words && !SYNTHETIC_USER.test(words)) asks.clear();
    }
  }
}

/** The clarify dock follows this watch's open calls (a stopped watch no longer speaks for the thread). */
function syncAsks(watch: Watch): void {
  if (watches.get(watch.threadId) !== watch) return;
  liveQuestions.sync(claudeQuestionTarget(watch), [...watch.asks.values()]);
}

/** A watch armed with no hand-off starts at the transcript's end: read the tail once for an open question. */
async function scanAsks(watch: Watch): Promise<void> {
  watch.asksReady = true;
  if (!watch.file) return;
  try { trackAsks(watch.asks, splitJsonlChunk('', await readTail(watch.file, ASK_SCAN_BYTES)).entries); } catch { /* unreadable: rows to come still count */ }
  syncAsks(watch);
}

function claudeQuestionTarget(watch: Watch): LiveTarget {
  const { threadId, sessionId, bin, deps } = watch;
  return {
    threadId,
    kind: 'claude',
    emit: watch.emit,
    drive: deps.pane ?? ((operation) => withClaudePane(bin, sessionId, operation)),
    watched: () => watches.has(threadId),
  };
}

/**
 * Exclusive use of a live Claude pane, revalidated now (registry identity, then
 * the pane matched on its pty): an answer joins the one chain every terminal
 * write takes, so a send or a steer can never interleave with its keys.
 */
export function withClaudePane<T>(bin: string, sessionId: string, operation: (io: PaneIO) => Promise<T>, deps: PaneDeps = paneDefaults): Promise<T> {
  const run = terminalSend.catch(() => {}).then(async () => {
    const { live } = await liveEndpoint(bin, sessionId, 'answer');
    const endpoint = await resolveTmuxEndpoint(live);
    if (!endpoint) throw new HttpError(409, 'conflict', false, 'The tmux pane no longer matches Claude’s live terminal.');
    return operation(paneIO(endpoint, deps));
  });
  terminalSend = run.then(() => {}, () => {});
  return run;
}

/** One pane as the question driver reads and types it. */
export function paneIO(endpoint: ResolvedTmuxEndpoint, deps: PaneDeps = paneDefaults): PaneIO {
  const tmux = (args: string[]) => deps.run(tmuxArgs(endpoint.socket, args));
  return {
    capture: () => tmux(['capture-pane', '-p', '-t', endpoint.target]),
    key: async (key) => { await tmux(['send-keys', '-t', endpoint.target, key]); },
    paste: async (text) => {
      const buffer = `tiller-ask-${randomUUID()}`;
      await tmux(['set-buffer', '-b', buffer, '--', text]);
      // -r keeps line feeds as line feeds; without it tmux sends carriage returns, which the
      // answer field stores verbatim as `\r` (measured on 2.1.282).
      await tmux(['paste-buffer', '-b', buffer, '-p', '-r', '-d', '-t', endpoint.target]);
    },
    inCopyMode: async () => (await tmux(['display-message', '-p', '-t', endpoint.target, '#{pane_in_mode}'])).trim() === '1',
  };
}

async function watchIdleCompletion(watch: Watch): Promise<void> {
  // Some CLI versions omit stop_reason in the transcript. A real registry idle
  // transition after a newly observed reply closes that turn, once.
  if (!watch.notice?.replyAt || watch.notice.notified || Date.now() - watch.notice.replyAt < 1000) return;
  if (await watch.deps.state?.(watch.bin, watch.sessionId) === 'idle') emitWatchCompletion(watch, watch.notice.failed ? 'failed' : 'completed');
}

async function pollOnce(watch: Watch): Promise<void> {
  try {
    if (Date.now() > watch.leaseUntil) {
      stopWatch(watch.threadId);
      return;
    }

    if (!watch.file) {
      // A brand-new session writes its transcript after the first prompt.
      watch.file = watch.deps.locate(watch.sessionId);
      if (watch.file) armFileWatch(watch);
    }
    if (!watch.file) {
      // Nothing on disk yet: asking the SDK would throw and end the watch
      // that the very next prompt needs. Liveness only, try again later.
      if (!(await watch.deps.isLive(watch.bin, watch.sessionId))) {
        if (watch.notice?.failed) emitWatchCompletion(watch, 'failed');
        liveQuestions.drop(watch.threadId); // nothing waits in a terminal that let go
        watch.emit('tiller/claudeLive', { threadId: watch.threadId, live: false });
        stopWatch(watch.threadId);
      }
      return;
    }
    // Armed without a hand-off: the session may already be parked on a question.
    if (!watch.asksReady) await scanAsks(watch);
    // Only the appended bytes are read and parsed (never the whole transcript): stat first so an
    // unchanged file costs one syscall, then read from the byte offset, keep the torn last line.
    let size = -1;
    try { size = statSync(watch.file).size; } catch { /* rotated or gone: treat as unchanged */ }
    if (watch.offset < 0) {
      // Baseline: stream from here. (A hydration hands over its own byte offset instead.)
      watch.offset = Math.max(0, size);
      watch.remainder = '';
    } else if (size >= 0 && size < watch.offset) {
      // Rewritten shorter (a rewind): do not replay the file — pick up from its new end.
      watch.offset = size;
      watch.remainder = '';
    } else if (size > watch.offset) {
      const { text, next } = await watch.deps.readAppended(watch.file, watch.offset);
      watch.offset = next;
      const parsed = splitJsonlChunk(watch.remainder, text);
      watch.remainder = parsed.remainder;
      const fresh = parsed.entries.filter((entry) => {
        // A queued prompt is known to a hydration by its source uuid, to the file by its own.
        const keys = [entry?.uuid, entry?.attachment?.source_uuid].filter((key): key is string => typeof key === 'string' && key !== '');
        if (keys.some((key) => watch.seen.has(key))) return false;
        for (const key of keys) { watch.seen.add(key); if (watch.seen.size > 600) watch.seen.delete(watch.seen.values().next().value as string); }
        return true;
      });
      if (fresh.length) {
        watch.leaseUntil = Math.max(watch.leaseUntil, Date.now() + WATCH_LEASE_MS); // a busy session keeps its tail
        watch.count = Math.max(0, watch.count) + fresh.length;
        const model = modelFromEntries(fresh);
        if (model) watch.onModel?.(model);
        for (const { phase, item, entry } of mapTranscriptRows(watch.threadId, watch.cursor, fresh)) {
          // A row the helm itself pasted was echoed at send time: it arrives as that echo, never twice.
          if (phase === 'done' && item.type === 'userMessage' && !foldEcho(watch.threadId, item, entryKey(entry), entryTime(entry))) continue;
          watch.emit(phase === 'open' ? 'item/started' : 'item/completed', {
            threadId: watch.threadId,
            item,
          });
        }
      }
      watchTurnNotices(watch, fresh);
      if (next < size) { scheduleWatch(watch, 0); return; } // a big append: keep draining before the liveness check
    } else if (size === watch.offset) {
      // Unchanged: liveness and completion for CLI versions without stop_reason.
      await watchIdleCompletion(watch);
      if (!(await watch.deps.isLive(watch.bin, watch.sessionId))) {
        if (watch.notice?.failed) emitWatchCompletion(watch, 'failed');
        liveQuestions.drop(watch.threadId); // nothing waits in a terminal that let go
        watch.emit('tiller/claudeLive', { threadId: watch.threadId, live: false });
        stopWatch(watch.threadId);
      }
      return;
    }

    if (!(await watch.deps.isLive(watch.bin, watch.sessionId))) {
        if (watch.notice?.failed) emitWatchCompletion(watch, 'failed');
      // The terminal let go — the thread is writable now.
      liveQuestions.drop(watch.threadId); // nothing waits in a terminal that let go
      watch.emit('tiller/claudeLive', { threadId: watch.threadId, live: false });
      stopWatch(watch.threadId);
    }
  } catch {
    stopWatch(watch.threadId); // transcript vanished or SDK refused — stop quietly
  }
}

// ------------------------------------------------------- registry watching

export type SessionsWatcherOptions = {
  /** Registry `sessions/` directories to watch; re-scanned every tick. */
  roots?: () => string[];
  onChange: (reason: 'fs' | 'tick') => void;
  /** Identity of the live set; a change fires `onChange`. */
  signature?: () => string;
  debounceMs?: number;
  minGapMs?: number;
  tickMs?: number;
  now?: () => number;
};

export type SessionsWatcher = { stop(): void; signature(): string; watchedRoots(): string[] };

/** Cheap identity of the live set: who is live, under which pid, in which state. */
export function registrySignature(
  roots: readonly string[] = registrySearchRoots(),
  readStart: (pid: number) => number | null = processStart,
  readTty: (pid: number, registryTty: unknown) => string | null = processTty,
): string {
  const registry = registryBySessionRoots(roots, readStart, readTty);
  return [...registry.entries()]
    .map(([sessionId, info]) =>
      `${sessionId}|${info.pid}|${info.procStart}|${info.status ?? ''}|${info.statusUpdatedAt ?? ''}|${info.name ?? ''}|${info.tmux ?? ''}`)
    .sort()
    .join('\n');
}

/**
 * Push instead of poll: fs.watch on every live registry directory (a row is
 * written when a session starts, ends, or flips busy/idle) plus a two-second
 * re-validation tick (a process that died without cleaning its row). Either
 * path fires `onChange` only when the live set's signature really changed,
 * debounced 300 ms and at most once per two seconds.
 */
export function startSessionsWatcher(opts: SessionsWatcherOptions): SessionsWatcher {
  const roots = opts.roots ?? (() => registrySearchRoots());
  const signature = opts.signature ?? (() => registrySignature(roots()));
  const debounceMs = opts.debounceMs ?? 300;
  const minGapMs = opts.minGapMs ?? 2000;
  const tickMs = opts.tickMs ?? 2000;
  const now = opts.now ?? Date.now;
  const watchers = new Map<string, FSWatcher>();
  let last = signature();
  let lastFire = Number.NEGATIVE_INFINITY;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let pendingReason: 'fs' | 'tick' = 'fs';
  let stopped = false;

  const fire = () => {
    debounce = null;
    if (stopped) return;
    lastFire = now();
    opts.onChange(pendingReason);
  };
  const trigger = (reason: 'fs' | 'tick') => {
    const current = signature();
    if (current === last) return;
    last = current;
    pendingReason = reason;
    if (debounce) return;
    const wait = Math.max(debounceMs, lastFire + minGapMs - now());
    debounce = setTimeout(fire, wait);
    debounce.unref?.();
  };
  const armRoots = () => {
    const wanted = new Set<string>();
    for (const root of roots()) {
      let key: string;
      try {
        key = realpathSync(root);
        if (!statSync(root).isDirectory()) continue;
      } catch {
        continue;
      }
      wanted.add(key);
      if (watchers.has(key)) continue;
      try {
        const watcher = fsWatch(root, { persistent: false }, () => trigger('fs'));
        watcher.on('error', () => {
          watcher.close();
          if (watchers.get(key) === watcher) watchers.delete(key);
        });
        watchers.set(key, watcher);
      } catch {
        /* the tick still covers this root */
      }
    }
    for (const [key, watcher] of watchers) {
      if (!wanted.has(key)) {
        watcher.close();
        watchers.delete(key);
      }
    }
  };
  armRoots();
  const tick = setInterval(() => {
    armRoots();
    trigger('tick');
  }, tickMs);
  tick.unref?.();

  return {
    stop() {
      stopped = true;
      clearInterval(tick);
      if (debounce) clearTimeout(debounce);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
    signature: () => last,
    watchedRoots: () => [...watchers.keys()],
  };
}
