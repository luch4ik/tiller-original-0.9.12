/**
 * Bridge to Claude Code — the second engine.
 *
 * Claude speaks its own newline-delimited stream-json over stdio, not the
 * codex app-server JSON-RPC. This adapter owns one long-lived `claude -p`
 * process per thread and re-emits everything in the codex notification
 * vocabulary, so the SSE hub, the client reducer and the approval dock work
 * unchanged. Thread ids are `claude-<uuid>` — the uuid doubles as claude's
 * session id (`--session-id` on first spawn, `--resume` after a death), which
 * is what lets a thread survive server restarts.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { agentLaunch } from './agentLauncher.js';
import { childEnv } from './childEnv.js';
import { HttpError } from './httpError.js';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { readJsonState, writeJsonAtomic } from './stateFile.js';
import { base64ImageSize, rememberInlineImage, unchangedImageFile } from './inlineMedia.js';
import { BOOT_SECONDS } from './promptIds.js';

/** Session ids are UUIDs and nothing else: the suffix is spliced into the
 * `claude --resume` argv and into a transcript path, so it must never carry
 * flags, spaces or path segments (same class as the hermes id fix, 2026-09-16). */
const CLAUDE_THREAD_ID = /^claude-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const BIN = process.env.TILLER_CLAUDE_BIN ?? 'claude';

/** Default workspace for new cwd-less threads (see startThread). */
export const DEFAULT_THREAD_CWD =
  process.env.TILLER_CLAUDE_CWD ??
  path.join(process.env.HOME ?? process.cwd(), 'tmp', 'helm-threads');

/**
 * Plain Claude uses Claude Code's own OAuth session. Endpoint credentials are
 * injected only when an explicit non-default transport is configured; wrapper
 * sessions keep owning their own endpoint/auth environment.
 */
const CLAUDE_BASE_URL = process.env.TILLER_CLAUDE_BASE_URL ?? '';
const CLAUDE_AUTH_TOKEN = process.env.TILLER_CLAUDE_AUTH_TOKEN ?? '';
const CLAUDE_TRANSPORT = process.env.TILLER_CLAUDE_TRANSPORT ?? 'oauth';
const CLAUDE_MODEL = process.env.TILLER_CLAUDE_MODEL ?? '';
const CLAUDE_CONFIG_DIR = process.env.TILLER_CLAUDE_CONFIG_DIR ?? '';

/**
 * Whether this engine has anything to authenticate with.
 *
 * An engine with no credential is not a failing engine: a probe that cannot
 * run must not read as an outage, or the operator goes hunting for a broken
 * upstream that is really a signed-out client.
 */
export function claudeConfigured(): boolean {
  if (CLAUDE_TRANSPORT === 'endpoint') return Boolean(CLAUDE_BASE_URL && CLAUDE_AUTH_TOKEN);
  // Plain Claude Code owns its own OAuth session, so the store is the check.
  try {
    const store = JSON.parse(readFileSync(
      path.join(CLAUDE_CONFIG_DIR || path.join(process.env.HOME ?? '', '.claude'), '.credentials.json'), 'utf8'));
    const oauth = store?.claudeAiOauth ?? {};
    return Boolean(oauth.accessToken || oauth.refreshToken);
  } catch { return false; }
}

export function spawnEnv(): NodeJS.ProcessEnv {
  const env = childEnv();
  // Leaked knobs from other wrappers would silently redirect config or models.
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CLAUDE_CODE_SUBAGENT_MODEL;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_AUTH_TOKEN;
  if (CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = CLAUDE_CONFIG_DIR;
  if (CLAUDE_TRANSPORT === 'endpoint') {
    if (CLAUDE_BASE_URL) env.ANTHROPIC_BASE_URL = CLAUDE_BASE_URL;
    if (CLAUDE_AUTH_TOKEN) env.ANTHROPIC_AUTH_TOKEN = CLAUDE_AUTH_TOKEN;
  }
  if (CLAUDE_MODEL) {
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = CLAUDE_MODEL;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = CLAUDE_MODEL;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = CLAUDE_MODEL;
    env.ANTHROPIC_SMALL_FAST_MODEL = CLAUDE_MODEL;
  }
  return env;
}

/**
 * Classify a terminal `result` event. Cancellation is read ONLY from the
 * structured subtype/stop_reason/terminal_reason fields (anchored match) —
 * never from the human-readable `result` text, which for API errors can
 * mention words like "interruptions" while the turn is an ordinary failure.
 */
export function resultStatus(event: any): 'interrupted' | 'failed' | 'completed' {
  const interrupted = [event?.subtype, event?.stop_reason, event?.terminal_reason].some((reason) =>
    /^(?:interrupt(?:ed|ion)?|user_interrupt|abort(?:ed|ing)?(?:_streaming)?|cancel(?:led|ed)|user_cancel(?:led|ed))$/i.test(
      String(reason ?? ''),
    ),
  );
  if (interrupted) return 'interrupted';
  return event?.is_error === true ? 'failed' : 'completed';
}

/**
 * What a failed `result` says went wrong. Error subtypes (`error_during_execution`,
 * `error_max_turns`, …) carry no `result` text — their reasons are in `errors`.
 */
export function resultFailure(event: any): string {
  const errors = Array.isArray(event?.errors)
    ? event.errors.filter((line: unknown): line is string => typeof line === 'string' && line.trim() !== '')
    : [];
  if (errors.length) return errors.join('\n').slice(0, 4000);
  if (typeof event?.result === 'string' && event.result.trim()) return event.result;
  return String(event?.subtype ?? 'claude failed');
}

/** Approval ids live above every id codex will ever mint, so one decision
    endpoint can route by number alone. */
const APPROVAL_BASE = 1_000_000;

/** Tiller's four postures → claude permission modes. */
const MODE_MAP: Record<string, string> = {
  read: 'plan',
  ask: 'manual',
  auto: 'acceptEdits',
  full: 'bypassPermissions',
};
const CLAUDE_MODES = ['plan', 'manual', 'acceptEdits', 'bypassPermissions'];

/** Tunables for a child's lifetime; exported so tests can shorten them. */
export const CLAUDE_TIMING = {
  /** A running turn with no output this long is a hung child. Parked approvals
   * and questions are exempt — a human may take hours. Claude's own Bash tool
   * caps a command at ten minutes, so legitimate work is never this quiet. */
  turnSilenceMs: 30 * 60_000,
  /** An interrupt the child never answers ends in SIGTERM after this long. */
  interruptGraceMs: 10_000,
  /** How long a result waits when a steered message is still queued in the
   * CLI: it may be answered as a continuation of this same turn. */
  queuedInputGraceMs: 4_000,
  /** A child idle between turns this long is stopped; the next turn resumes it. */
  childIdleMs: 10 * 60_000,
};

/** A child the helm can still write to: alive, stdin open. */
function writable(proc: ChildProcessWithoutNullStreams | null | undefined): proc is ChildProcessWithoutNullStreams {
  const stdin = proc?.stdin;
  return Boolean(proc && !proc.killed && proc.exitCode === null && !proc.signalCode && stdin && !stdin.destroyed && !stdin.writableEnded);
}

/** What survives a helm restart for each thread: the posture the owner chose
 * and the directory its session lives in. */
type SavedThread = { mode: string; cwd: string | null; at: number };
const MAX_SAVED_THREADS = 1000;

export type ClaudeApproval = {
  id: number;
  method: string;
  params: Record<string, unknown>;
  receivedAt: string;
};

export type ToolMeta = {
  itemType: string;
  item: Record<string, unknown>;
  /** The tool's name, for naming the images it returns. */
  tool?: string;
  /** What a `Read` read: the file an image result shows, when it is still that file. */
  readPath?: string;
};

/** What an MCP server asked for through the CLI's `elicitation` control request. */
type ElicitationAsk = { mode: string; schema: Record<string, unknown> | null; elicitationId: string | null };

/** CLI notices may carry terminal colour codes; the phone shows plain text. */
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
export function plainNotice(value: unknown, max = 2000): string {
  return typeof value === 'string' ? value.replace(ANSI, '').trim().slice(0, max) : '';
}

/**
 * The form an `accept` carries when the human could only say yes: the schema's
 * own defaults, nothing invented. A form whose required fields have no default
 * is accepted empty and the MCP server decides — the turn never hangs on it.
 */
export function elicitationDefaults(schema: Record<string, unknown> | null): Record<string, unknown> {
  const properties = schema?.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return {};
  const content: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(properties as Record<string, any>)) {
    if (spec && typeof spec === 'object' && 'default' in spec) content[key] = spec.default;
  }
  return content;
}

/** Foreign (not engine-run) threads kept hydrated in memory; older ones re-hydrate on open. */
const MAX_RESIDENT_THREADS = 24;
/** A watched foreign thread's resident history: hydration keeps 800 rows, a long watch adds to them. */
const MAX_WATCHED_ITEMS = 1200;

type Thread = {
  id: string;
  sessionId: string;
  cwd: string | null;
  mode: string;
  proc: ChildProcessWithoutNullStreams | null;
  buffer: string;
  /** True once the session exists on disk — respawns must --resume. */
  started: boolean;
  running: boolean;
  turnSeq: number;
  itemSeq: number;
  activeTurnId: string | null;
  /** Last prime/resume — the eviction order for threads this engine does not own. */
  touchedAt: number;
  /** Streaming text/thinking blocks by content index. */
  liveBlocks: Map<number, { itemId: string; kind: 'text' | 'thinking' }>;
  /** The API message streaming now (`message_start`): its blocks are named after it (transcriptIds). */
  messageId: string | null;
  /** Whole `assistant` messages seen per API message id: each delivers the next block. */
  blockCounts: Map<string, number>;
  /** tool_use id → the item we opened for it, so the result can close it. */
  liveTools: Map<string, ToolMeta>;
  /** tool_use ids whose approval the human denied — render as declined. */
  declinedTools: Set<string>;
  /** In-memory transcript — session-only hydration for reloads. */
  items: Record<string, unknown>[];
  name: string | null;
  updatedAt: number;
  /** User messages written for the active turn that no `result` has answered
   * yet: the turn's own message plus every steer. */
  inputs: number;
  /** A result that arrived while a steered message was still queued. */
  held: { event: any; timer: ReturnType<typeof setTimeout> } | null;
  /** Set by interrupt(): however the child goes, the turn ends as interrupted. */
  interrupting: ReturnType<typeof setTimeout> | null;
  /** While running: fails a silent turn. Between turns: stops an idle child. */
  watchdog: ReturnType<typeof setTimeout> | null;
  /** Why the helm itself is ending the child, for the turn's failure message. */
  ending: string | null;
};

export function oneLineText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (part?.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** A fake unified diff for Edit's old/new pair — enough for the diff view. */
function editDiff(oldText: string, newText: string): string {
  const del = oldText ? oldText.replace(/\n$/, '').split('\n').map((l) => `-${l}`) : [];
  const add = newText ? newText.replace(/\n$/, '').split('\n').map((l) => `+${l}`) : [];
  return [...del, ...add].join('\n');
}

/** Keep displayed tool fields bounded even when a transcript carries a huge file. */
export function capToolText(value: string): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= 32_768) return value;
  const suffix = '\n[truncated]';
  return bytes.subarray(0, 32_768 - Buffer.byteLength(suffix)).toString('utf8').replace(/\uFFFD$/, '') + suffix;
}

// ------------------------------------------------------------------ item ids

/** A transcript identifier as an id segment: its own safe characters, bounded; null when none. */
function idPart(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const part = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
  return part || null;
}

/**
 * Item ids made of the transcript's own identifiers, shared by the live engine and every reading
 * of a transcript (sessions.ts `mapEntries`: hydration and the watch tail). The engine used to
 * number its rows per process (`-i<n>`) and a hydration by position (`-h<n>`), so after a helm
 * restart the re-read of a Tiller-owned thread matched none of the rows a client held and its tail
 * showed twice (dupes lane, 2026-10-24). These never depend on what came before:
 *
 *  - a prompt: the uuid of its user entry — the `uuid` the engine stamps on the message it writes
 *    to the CLI, or a queued prompt's `source_uuid`;
 *  - a text or thinking block: its API message id and its index in that message. The CLI writes
 *    one transcript entry per content block, in order, so a reader counts the entries sharing
 *    the message id; an entry naming no message uses its own uuid;
 *  - a tool call: its `tool_use` id; an image the call returned: that id and the image's place;
 *  - an annotation (a peer's message, a system line): its entry uuid.
 *
 * Each returns null when the identifier is missing: the caller falls back to its own counter.
 */
export const transcriptIds = {
  prompt: (threadId: string, uuid: unknown): string | null => {
    const part = idPart(uuid);
    return part ? `${threadId}-u-${part}` : null;
  },
  block: (threadId: string, messageId: unknown, index: number): string | null => {
    const part = idPart(messageId);
    return part && Number.isInteger(index) && index >= 0 ? `${threadId}-m-${part}-${index}` : null;
  },
  entryBlock: (threadId: string, uuid: unknown, index: number): string | null => {
    const part = idPart(uuid);
    return part && Number.isInteger(index) && index >= 0 ? `${threadId}-e-${part}-${index}` : null;
  },
  tool: (threadId: string, toolUseId: unknown): string | null => {
    const part = idPart(toolUseId);
    return part ? `${threadId}-t-${part}` : null;
  },
  toolImage: (threadId: string, toolUseId: unknown, index: number): string | null => {
    const part = idPart(toolUseId);
    return part ? `${threadId}-t-${part}-img${index}` : null;
  },
  note: (threadId: string, uuid: unknown): string | null => {
    const part = idPart(uuid);
    return part ? `${threadId}-n-${part}` : null;
  },
  system: (threadId: string, uuid: unknown): string | null => {
    const part = idPart(uuid);
    return part ? `${threadId}-s-${part}` : null;
  },
};

/** The next index of a block of API message `messageId`, counted per message (bounded memory). */
export function nextBlockIndex(counts: Map<string, number>, messageId: string): number {
  const index = counts.get(messageId) ?? 0;
  counts.delete(messageId);
  counts.set(messageId, index + 1);
  while (counts.size > 256) counts.delete(counts.keys().next().value as string);
  return index;
}

/** Ids for the images one tool result returned, in order (`toolResultImages`' `nextId`). */
export function toolImageIds(threadId: string, toolUseId: unknown, fallback: () => string): () => string {
  let index = 0;
  return () => transcriptIds.toolImage(threadId, toolUseId, index++) ?? fallback();
}

/** Live rows with no transcript twin, numbered per process: the boot tag keeps a restarted
 * helm's `-i1` from landing on a row an earlier process called `-i1`. */
const BOOT_TAG = randomUUID().slice(0, 8);

/**
 * One claude tool call → the tiller item that renders it. Shared between the
 * live engine and disk hydration (sessions.ts), so history and streaming
 * turns come out pixel-identical.
 */
export function toolItemFor(itemId: string, tool: string, input: any): ToolMeta {
  const meta = toolItemBody(itemId, tool, input);
  meta.tool = tool;
  if (tool === 'Read' && typeof input?.file_path === 'string') meta.readPath = input.file_path;
  return meta;
}

function toolItemBody(itemId: string, tool: string, input: any): ToolMeta {
  // Plans render as first-class plan cards, not raw tool rows.
  if (tool === 'TodoWrite') {
    const todos = Array.isArray(input?.todos) ? input.todos : [];
    const text = todos
      .map((t: any) => {
        const mark = t?.status === 'completed' ? '☑' : t?.status === 'in_progress' ? '◐' : '☐';
        return `${mark} ${String(t?.content ?? '')}`;
      })
      .filter((line: string) => line.length > 2)
      .join('\n');
    return { itemType: 'plan', item: { type: 'plan', id: itemId, text: capToolText(text), status: 'inProgress' } };
  }
  if (tool === 'ExitPlanMode' && typeof input?.plan === 'string' && input.plan.trim()) {
    return { itemType: 'plan', item: { type: 'plan', id: itemId, text: capToolText(input.plan), status: 'inProgress' } };
  }

  if (tool === 'Bash') {
    return {
      itemType: 'commandExecution',
      item: {
        type: 'commandExecution',
        id: itemId,
        command: capToolText(String(input.command ?? '')),
        status: 'inProgress',
      },
    };
  }

  if (tool === 'Write' || tool === 'Edit' || tool === 'NotebookEdit') {
    const path = String(input.file_path ?? input.notebook_path ?? 'file');
    const change =
      tool === 'Write'
        ? { path, kind: 'add', diff: capToolText(String(input.content ?? '')) }
        : {
            path,
            kind: 'update',
            diff: capToolText(editDiff(capToolText(String(input.old_string ?? '')), capToolText(String(input.new_string ?? input.new_source ?? '')))),
          };
    return {
      itemType: 'fileChange',
      item: { type: 'fileChange', id: itemId, changes: [change], status: 'inProgress' },
    };
  }

  // Everything else — Read, Glob, Task, WebSearch… — is a generic tool row.
  const summary =
    typeof input.pattern === 'string'
      ? input.pattern
      : typeof input.file_path === 'string'
        ? input.file_path
        : typeof input.query === 'string'
          ? input.query
          : typeof input.url === 'string'
            ? input.url
            : undefined;
  return {
    itemType: 'mcpToolCall',
    item: {
      type: 'mcpToolCall',
      id: itemId,
      server: 'claude',
      tool: summary ? `${tool} · ${summary.slice(0, 60)}` : tool,
      arguments: Buffer.byteLength(JSON.stringify(input)) > 32_768 ? capToolText(JSON.stringify(input)) : input,
      status: 'inProgress',
    },
  };
}

// ------------------------------------------------------------------ images

/**
 * What an agent looked at is shown, not summarised as "[image]": every image a
 * tool returned (a `Read` of a screenshot, a PDF's pages, an MCP screenshot)
 * becomes an `imageView` row after the tool's own row, and an image pasted
 * into the prompt becomes a `localImage` part of the user message — the same
 * vocabulary codex uses, so both clients render them inline already.
 *
 * Where the picture comes from is settled later (`settleInlineImages`): the
 * file the agent read when it is still the file it saw, otherwise the bytes
 * the transcript itself carries, through the inline media store. Hydration
 * settles only the rows that survive its tail window, so a transcript with
 * two thousand screenshots does not decode two thousand images.
 */
type PendingImage = { data: string; mediaType: string | null; name: string; sourcePath: string | null; at: number | null };
const pendingImages = new WeakMap<object, PendingImage>();
const IMAGE_PATH = /\.(png|jpe?g|webp|gif|avif|bmp|heic|heif)$/i;
/** A PDF read returns a page per image; a phone transcript shows the first few. */
const MAX_RESULT_IMAGES = 6;

function base64Image(block: any): { data: string; mediaType: string | null } | null {
  if (block?.type !== 'image') return null;
  if (block.source?.type === 'base64' && typeof block.source.data === 'string') {
    return { data: block.source.data, mediaType: typeof block.source.media_type === 'string' ? block.source.media_type : null };
  }
  if (typeof block.data === 'string') return { data: block.data, mediaType: typeof block.mimeType === 'string' ? block.mimeType : null };
  return null;
}

/** Transcript rows carry an ISO timestamp; a live stream event may not. */
export function entryTime(entry: any): number | null {
  const at = typeof entry?.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(at) ? at : null;
}

/** `imageView` rows for the images in one tool_result's content. */
export function toolResultImages(content: unknown, meta: ToolMeta | undefined, at: number | null, nextId: () => string): Record<string, unknown>[] {
  if (!Array.isArray(content)) return [];
  const images = content.map(base64Image).filter((image): image is NonNullable<typeof image> => image !== null);
  const read = meta?.readPath ?? null;
  const stem = read ? path.basename(read).replace(/\.[^.]+$/, '') : String(meta?.tool ?? 'image').split('__').pop() || 'image';
  return images.slice(0, MAX_RESULT_IMAGES).map((image, index) => {
    const item: Record<string, unknown> = { type: 'imageView', id: nextId() };
    // One image from a Read of an image file is that file; a PDF's pages are not.
    const sourcePath = read && images.length === 1 && IMAGE_PATH.test(read) ? read : null;
    pendingImages.set(item, { ...image, sourcePath, at, name: sourcePath ? path.basename(sourcePath) : images.length > 1 ? `${stem}-${index + 1}` : stem });
    return item;
  });
}

/** A pasted image (`[Image #1]`) as a `localImage` part, settled like a tool's image. */
export function userImagePart(block: unknown, index: number, at: number | null): Record<string, unknown> | null {
  const image = base64Image(block);
  if (!image) return null;
  const part: Record<string, unknown> = { type: 'localImage' };
  pendingImages.set(part, { ...image, sourcePath: null, at, name: `pasted-image-${index + 1}` });
  return part;
}

function settledPath(pending: PendingImage): string | null {
  if (pending.sourcePath && unchangedImageFile(pending.sourcePath, pending.at)) return pending.sourcePath;
  return rememberInlineImage(pending.data, pending.mediaType, pending.name);
}

/** Originals above this are previewed from the transcript's own (≤2000 px) copy. */
const PREVIEW_ABOVE_BYTES = 1_500_000;

/**
 * A light copy for inline display when the file the agent read is heavy: a
 * 2560×1440 PNG capture is 3–6 MB through the laptop tunnel to a phone that
 * decodes it at 1024 px. The transcript holds the copy the model saw; `path`
 * stays the original, for opening at full size.
 */
function previewFor(pending: PendingImage, where: string): string | null {
  if (where !== pending.sourcePath) return null;
  try {
    const size = statSync(where).size;
    const copy = Math.floor(pending.data.length * 3 / 4);
    if (size <= PREVIEW_ABOVE_BYTES || copy * 2 > size) return null;
  } catch {
    return null;
  }
  return rememberInlineImage(pending.data, pending.mediaType, pending.name);
}

/**
 * Give pending image rows and parts their `path`. Rows whose bytes are not an
 * image we can serve are dropped (and a user message left with nothing).
 */
export function settleInlineImages<T extends Record<string, unknown>>(items: T[]): T[] {
  const out: T[] = [];
  for (const item of items) {
    const pending = pendingImages.get(item);
    if (pending) {
      pendingImages.delete(item);
      const where = settledPath(pending);
      if (!where) continue;
      const row = item as Record<string, unknown>;
      row.path = where;
      if (pending.sourcePath && where !== pending.sourcePath) row.sourcePath = pending.sourcePath;
      const preview = previewFor(pending, where);
      if (preview) row.preview = preview;
      // The shape the agent saw (a resized copy keeps the aspect): clients reserve the box before loading.
      const size = base64ImageSize(pending.data);
      if (size) { row.width = size.width; row.height = size.height; }
    }
    if (item.type === 'userMessage' && Array.isArray(item.content)) {
      const parts = (item.content as Record<string, unknown>[]).filter((part) => {
        const image = part && typeof part === 'object' ? pendingImages.get(part) : undefined;
        if (!image) return true;
        pendingImages.delete(part);
        const where = settledPath(image);
        if (where) {
          part.path = where;
          const size = base64ImageSize(image.data);
          if (size) { part.width = size.width; part.height = size.height; }
        }
        return Boolean(where);
      });
      if (parts.length !== (item.content as unknown[]).length) (item as Record<string, unknown>).content = parts;
      if (!parts.length) continue;
    }
    out.push(item);
  }
  return out;
}

export class ClaudeEngine extends EventEmitter {
  private readonly threads = new Map<string, Thread>();
  /** threadId → posture and cwd, persisted when the engine has a state file. */
  private readonly saved = new Map<string, SavedThread>();
  private readonly approvals = new Map<
    number,
    ClaudeApproval & {
      threadId: string;
      requestId: string;
      toolUseId: string;
      suggestions: unknown;
      /** Set for an MCP server's `elicitation` request, which answers with an action, not a behavior. */
      elicitation?: ElicitationAsk;
    }
  >();
  /** Seeded per boot inside 1M–4M (promptIds.ts): a card held across a restart never names a new prompt. */
  private nextApprovalId = APPROVAL_BASE + BOOT_SECONDS % 3_000_000;
  /** Threads whose turn shows a `tiller/turnProgress` line (an API retry) that the next output clears. */
  private readonly progressShown = new Set<string>();

  /** AskUserQuestion → the clarify dock. One control_request can carry up to
   * four questions; each gets its own dock entry and the single response goes
   * back only once every question has an answer. */
  private readonly questions = new Map<
    number,
    {
      id: number;
      threadId: string;
      question: string;
      choices: string[];
      multiSelect: boolean;
      group: {
        requestId: string;
        input: Record<string, unknown>;
        /** Keyed by the dock id, not question text: Claude can ask two
         * questions with identical wording in one request. */
        answers: Map<number, { question: string; value: string }>;
        total: number;
      };
    }
  >();
  private nextQuestionId = 9_000_000 + BOOT_SECONDS % 1_000_000_000; // clarify range, clear of approval ids and below the 2e9 live range; seeded per boot

  /**
   * `stateFile` keeps each thread's permission mode and cwd across restarts.
   * Without it a thread the owner set to read-only came back from a restart
   * or a takeover as acceptEdits — silently granted edits — and a resume from
   * $HOME could not find a session that lives in its own workspace.
   */
  constructor(private readonly stateFile: string | null = null) {
    super();
    if (!stateFile) return;
    const rows = readJsonState(stateFile, (value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Thread settings are not a map');
      return value as Record<string, any>;
    }, 'claude threads') ?? {};
    for (const [id, row] of Object.entries(rows)) {
      if (!CLAUDE_THREAD_ID.test(id) || !CLAUDE_MODES.includes(row?.mode)) continue;
      if (row.cwd !== null && typeof row.cwd !== 'string') continue;
      this.saved.set(id, { mode: row.mode, cwd: row.cwd, at: Number(row.at) || 0 });
    }
  }

  /** Persist a thread's posture and directory (see the constructor). */
  private remember(thread: Thread): void {
    if (!this.stateFile) return;
    this.saved.set(thread.id, { mode: thread.mode, cwd: thread.cwd, at: Date.now() });
    if (this.saved.size > MAX_SAVED_THREADS) {
      const oldest = [...this.saved.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [id] of oldest.slice(0, this.saved.size - MAX_SAVED_THREADS)) this.saved.delete(id);
    }
    this.persistSaved();
  }

  private persistSaved(): void {
    if (!this.stateFile) return;
    try { writeJsonAtomic(this.stateFile, Object.fromEntries(this.saved)); }
    catch (error) { this.emit('log', `thread settings could not be saved: ${(error as Error).message}`); }
  }

  /** True when at least one claude thread exists (drawer merge). */
  listThreads(): { id: string; name: string | null; preview: string; updatedAt: number; cwd: string | null }[] {
    return [...this.threads.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((t) => ({
        id: t.id,
        name: t.name,
        preview: t.name ?? '',
        updatedAt: Math.floor(t.updatedAt / 1000),
        cwd: t.cwd,
      }));
  }

  owns(threadId: unknown): boolean {
    return typeof threadId === 'string' && CLAUDE_THREAD_ID.test(threadId);
  }

  /** True while this server holds the session's process — i.e. a live entry
      in the registry for this session is us, not some terminal. */
  hasProc(threadId: string): boolean {
    return Boolean(this.threads.get(threadId)?.proc);
  }

  /** True while this engine owns an active turn for the thread. */
  isRunning(threadId: string): boolean {
    return this.threads.get(threadId)?.running === true;
  }

  /**
   * The engine's word on its own run, for a re-read: a client that missed `turn/completed` (or
   * `turn/started`) while its stream was down settles (or adopts) the run from this instead of
   * showing "Working…" for good. A thread this engine does not run says `running: false`.
   */
  runState(threadId: string): { running: boolean; activeTurnId: string | null } {
    const thread = this.threads.get(threadId);
    return thread?.running ? { running: true, activeTurnId: thread.activeTurnId } : { running: false, activeTurnId: null };
  }

  hasThread(threadId: string): boolean {
    return this.threads.has(threadId);
  }

  /** Claim a released persisted session under Tiller's streaming transport. */
  claimThread(threadId: string): { pid: number | undefined } {
    const thread = this.threads.get(threadId) ?? this.adoptThread(threadId);
    const proc = this.ensureProc(thread);
    return { pid: proc.pid };
  }

  /**
   * Seed a thread with history hydrated from the session store on disk —
   * a foreign session being opened as a tiller chat, or one of our own after
   * a server restart. In-memory items always win; they're richer.
   */
  primeThread(
    threadId: string,
    seed: { items: Record<string, unknown>[]; cwd: string | null; name: string | null },
  ): void {
    const thread = this.threads.get(threadId) ?? this.adoptThread(threadId);
    if (thread.items.length === 0) thread.items = seed.items;
    thread.cwd ??= seed.cwd;
    thread.name ??= seed.name;
    thread.touchedAt = Date.now();
  }

  /**
   * Wrap an event sink so a live watch's rows (sessions.ts `watchSession`) also
   * land in the watched thread's resident history: a re-read of the thread then
   * returns them instead of the snapshot from its first open (review
   * 2026-10-10 F4). Only a thread that was hydrated is kept current; one that
   * never was hydrates from disk on its first read.
   */
  watchSink(emit: (method: string, params: any) => void): (method: string, params: any) => void {
    return (method, params) => {
      if ((method === 'item/started' || method === 'item/completed') && typeof params?.threadId === 'string'
        && params.item && typeof params.item.id === 'string') {
        this.mergeWatchedItem(params.threadId, params.item);
      }
      emit(method, params);
    };
  }

  /** Upsert one watched row by id; the newest [MAX_WATCHED_ITEMS] are kept. */
  mergeWatchedItem(threadId: string, item: Record<string, unknown>): void {
    const thread = this.threads.get(threadId);
    // An adopted thread whose hydration is still in flight has no history yet: a row stored now
    // (a terminal echo, say) would make `primeThread` skip the history the hydration brings.
    if (!thread || thread.proc || thread.running || !thread.items.length) return;
    // Writes a merged terminal prompt took in (sessions.ts `absorbedIds`) are that one row now.
    const absorbed = Array.isArray(item.absorbedIds) ? new Set(item.absorbedIds as unknown[]) : null;
    if (absorbed?.size) thread.items = thread.items.filter((row) => !absorbed.has(row.id));
    const items = thread.items;
    let at = -1;
    for (let i = items.length - 1; i >= 0; i--) if (items[i].id === item.id) { at = i; break; }
    if (at >= 0) items[at] = item;
    else items.push(item);
    if (items.length > MAX_WATCHED_ITEMS) {
      const marker = items[0]?.type === 'tiller/sys' && items[0]?.kind === 'elided' ? items[0] : { type: 'tiller/sys', id: `${threadId}-h0`, kind: 'elided' };
      thread.items = [marker, ...items.slice(items.length - MAX_WATCHED_ITEMS + 1)];
    }
    thread.updatedAt = Date.now();
  }

  /** Forget a foreign thread's cached history so the next read hydrates it from disk again. */
  dropHistory(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread || thread.proc || thread.running) return;
    thread.items = [];
  }

  /**
   * Hydrated history for threads this engine does not run (foreign live sessions the phone opened)
   * is a cache, not state: keep the most recently touched [MAX_RESIDENT_THREADS], drop the rest —
   * the next open re-hydrates from disk (2026-09-20: the helm held every opened session forever).
   */
  private evictResident(): void {
    const idle = [...this.threads.values()].filter((t) => !t.proc && !t.running && t.items.length > 0);
    if (idle.length <= MAX_RESIDENT_THREADS) return;
    idle.sort((a, b) => a.touchedAt - b.touchedAt);
    for (const victim of idle.slice(0, idle.length - MAX_RESIDENT_THREADS)) this.threads.delete(victim.id);
  }

  ownsApproval(id: number): boolean {
    return this.approvals.has(id);
  }

  ownsClarify(id: number): boolean {
    return this.questions.has(id);
  }

  /** Pending questions for client reconnect hydration. */
  listClarifies(): { id: number; threadId: string; question: string; choices: string[] | null; multiSelect: boolean }[] {
    return [...this.questions.values()].map(({ id, threadId, question, choices, multiSelect }) => ({
      id,
      threadId,
      question,
      choices: choices.length ? choices : null,
      multiSelect,
    }));
  }

  /** Answer one dock question; the tool response ships when the set is full. */
  resolveClarify(id: number, answer: string): void {
    const entry = this.questions.get(id);
    if (!entry) throw new Error('That question is gone.');
    const text = answer.trim();
    if (!text) throw new Error('Claude needs a non-empty answer.');

    // A process can exit between the dock render and the operator's tap. Do
    // not consume the question until we know the response can reach Claude;
    // otherwise the UI reports success while the turn is parked forever.
    const thread = this.threads.get(entry.threadId);
    if (!thread || !writable(thread.proc)) {
      throw new Error('Claude is no longer running; that question has expired.');
    }

    this.questions.delete(id);
    entry.group.answers.set(id, { question: entry.question, value: text });
    if (entry.group.answers.size < entry.group.total) {
      this.broadcast('tiller/clarifyResolved', { id });
      return;
    }

    const answers: Record<string, string> = {};
    entry.group.answers.forEach(({ question, value }) => {
      // AskUserQuestion's wire shape is keyed by question text. If a caller
      // repeats the same text, the last answer wins on the wire, but all dock
      // entries still have to be answered before the response is released.
      answers[question] = value;
    });
    const sent = this.send(thread, {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: entry.group.requestId,
        response: {
          behavior: 'allow',
          // The AskUserQuestion contract: the permission component returns
          // the human's picks in updatedInput.answers, keyed by question.
          updatedInput: { ...entry.group.input, answers },
        },
      },
    });
    if (!sent) {
      // Put the final dock entry back if a race closed stdin after the check.
      entry.group.answers.delete(id);
      this.questions.set(id, entry);
      throw new Error('Claude is no longer running; that question has expired.');
    }
    this.broadcast('tiller/clarifyResolved', { id });
  }

  /** Switch a thread's permission mode live (and for future respawns). */
  setMode(threadId: string, tillerMode: string): void {
    // A thread not yet reopened since a restart still gets (and keeps) its mode.
    const thread = this.threads.get(threadId) ?? (this.owns(threadId) ? this.adoptThread(threadId) : undefined);
    if (!thread) throw new HttpError(404, 'not_found', false, 'No such claude thread.');
    const mode = MODE_MAP[tillerMode] ?? tillerMode;
    // Validate the *mapped* name against what claude actually accepts. The old
    // list also carried tiller-side aliases ("auto", "dontAsk"); every alias
    // MODE_MAP knows is rewritten before this check, so those entries could
    // only ever wave through a name claude has no meaning for.
    if (!CLAUDE_MODES.includes(mode)) {
      throw new HttpError(400, 'invalid', false, `Unknown mode ${tillerMode}.`);
    }
    thread.mode = mode; // respawns pass --permission-mode
    this.remember(thread);

    // The mode sticks for the next respawn either way; only the live nudge
    // needs a running child, and send() skips a dead one.
    this.send(thread, {
      type: 'control_request',
      request_id: `mode-${randomUUID()}`,
      request: { subtype: 'set_permission_mode', mode },
    });
  }

  listApprovals(): ClaudeApproval[] {
    return [...this.approvals.values()].map(({ id, method, params, receivedAt }) => ({
      id,
      method,
      params,
      receivedAt,
    }));
  }

  // ----------------------------------------------------------------- notify

  private broadcast(method: string, params: unknown): void {
    this.emit('notification', { method, params });
  }

  /**
   * Every line to a child goes through here. A write to a child that had
   * already died threw EPIPE inside a request handler, or — emitted later on
   * an unlistened stdin — crashed the whole helm. False when the line could
   * not be handed to a live pipe.
   */
  private send(thread: Thread, payload: Record<string, unknown>): boolean {
    const proc = thread.proc;
    if (!writable(proc)) return false;
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch (error) {
      this.emit('log', `write to claude failed: ${(error as Error).message}`);
      return false;
    }
  }

  private record(thread: Thread, item: Record<string, unknown>): void {
    const at = thread.items.findIndex((i) => i.id === item.id);
    if (at === -1) thread.items.push({ ...item });
    else thread.items[at] = { ...thread.items[at], ...item };
  }

  private itemStarted(thread: Thread, item: Record<string, unknown>): void {
    this.record(thread, item);
    this.broadcast('item/started', {
      threadId: thread.id,
      turnId: thread.activeTurnId,
      item,
    });
  }

  private itemCompleted(thread: Thread, item: Record<string, unknown>): void {
    this.record(thread, item);
    this.broadcast('item/completed', { threadId: thread.id, item });
  }

  // ------------------------------------------------------------------ start

  /** Create a thread record (no process yet — first turn spawns it). */
  startThread(opts: { cwd?: string | null; mode?: string | null }): { id: string; cwd: string | null } {
    const sessionId = randomUUID();
    const thread: Thread = {
      id: `claude-${sessionId}`,
      sessionId,
      // New threads get an explicit neutral workspace, never $HOME: a child
      // spawned in $HOME inherits the operator's home project context (memory,
      // CLAUDE.md), which is slow to load and can trip model safeguards on
      // content unrelated to the thread. Legacy threads with cwd=null keep the
      // $HOME spawn fallback — claude sessions are cwd-scoped on disk, so
      // changing their cwd would break --resume.
      cwd: opts.cwd ?? DEFAULT_THREAD_CWD,
      mode: MODE_MAP[opts.mode ?? ''] ?? 'acceptEdits',
      proc: null,
      buffer: '',
      started: false,
      running: false,
      turnSeq: 0,
      itemSeq: 0,
      activeTurnId: null,
      touchedAt: Date.now(),
      liveBlocks: new Map(),
      messageId: null,
      blockCounts: new Map(),
      liveTools: new Map(),
      declinedTools: new Set(),
      items: [],
      name: null,
      updatedAt: Date.now(),
      inputs: 0,
      held: null,
      interrupting: null,
      watchdog: null,
      ending: null,
    };
    this.threads.set(thread.id, thread);
    this.remember(thread);
    this.broadcast('thread/started', { thread: { id: thread.id, cwd: thread.cwd } });
    return { id: thread.id, cwd: thread.cwd };
  }

  /** A thread we no longer hold in memory (server restart) — re-adopt it. */
  private adoptThread(threadId: string): Thread {
    const sessionId = threadId.slice('claude-'.length);
    const saved = this.saved.get(threadId);
    const thread: Thread = {
      id: threadId,
      sessionId,
      cwd: saved?.cwd ?? null,
      mode: saved?.mode ?? 'acceptEdits',
      proc: null,
      buffer: '',
      started: true, // assume it exists on disk; --resume will say otherwise
      running: false,
      turnSeq: 0,
      itemSeq: 0,
      activeTurnId: null,
      touchedAt: Date.now(),
      liveBlocks: new Map(),
      messageId: null,
      blockCounts: new Map(),
      liveTools: new Map(),
      declinedTools: new Set(),
      items: [],
      name: null,
      updatedAt: Date.now(),
      inputs: 0,
      held: null,
      interrupting: null,
      watchdog: null,
      ending: null,
    };
    this.threads.set(threadId, thread);
    this.evictResident();
    return thread;
  }

  private ensureProc(thread: Thread): ChildProcessWithoutNullStreams {
    if (writable(thread.proc)) return thread.proc;
    // A child whose pipe already closed is on its way out and its exit event
    // is a formality: settle it now so this turn gets a fresh child instead of
    // an EPIPE.
    if (thread.proc) this.onProcExit(thread, null);

    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool', 'stdio',
      '--permission-mode', thread.mode,
      ...(CLAUDE_MODEL ? ['--model', CLAUDE_MODEL] : []),
      ...(thread.started ? ['--resume', thread.sessionId] : ['--session-id', thread.sessionId]),
    ];

    const spawnCwd = thread.cwd ?? process.env.HOME ?? process.cwd();
    try {
      mkdirSync(spawnCwd, { recursive: true });
    } catch {
      /* exists or unwritable — spawn will surface a real error */
    }
    const launcher = agentLaunch('claude', args);
    const proc = spawn(launcher.command, launcher.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: spawnCwd,
      env: spawnEnv(),
    });
    thread.proc = proc;
    thread.started = true;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      thread.buffer += chunk;
      let nl: number;
      while ((nl = thread.buffer.indexOf('\n')) !== -1) {
        const line = thread.buffer.slice(0, nl).trim();
        thread.buffer = thread.buffer.slice(nl + 1);
        if (!line) continue;
        try {
          this.onEvent(thread, JSON.parse(line));
        } catch {
          /* non-JSON noise on stdout must not kill the stream */
        }
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => this.emit('log', chunk.trimEnd()));

    // EPIPE from a child that died mid-write is emitted here, asynchronously;
    // with no listener it was an uncaught exception that took the helm down.
    // A child that cannot read its input can never answer the turn either.
    proc.stdin.on('error', (error) => {
      this.emit('log', `stdin closed: ${error.message}`);
      if (thread.proc === proc) this.terminate(thread, 'Claude stopped reading its input before the turn finished');
    });

    proc.on('error', (err) => {
      this.emit('log', `spawn failed: ${err.message}`);
      this.onProcExit(thread, -1, proc);
    });
    proc.on('exit', (code) => this.onProcExit(thread, code, proc));

    return proc;
  }

  /**
   * End a child the helm has given up on. The exit handler settles its turn;
   * `reason` becomes that turn's failure message. SIGKILL follows if the
   * child ignores SIGTERM.
   */
  private terminate(thread: Thread, reason: string): void {
    const proc = thread.proc;
    if (!proc) return;
    thread.ending ??= reason;
    try {
      proc.stdin.end();
      proc.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }, 5_000).unref();
  }

  private clearTimers(thread: Thread): void {
    if (thread.held) clearTimeout(thread.held.timer);
    if (thread.interrupting) clearTimeout(thread.interrupting);
    if (thread.watchdog) clearTimeout(thread.watchdog);
    thread.held = null;
    thread.interrupting = null;
    thread.watchdog = null;
  }

  /**
   * One timer per thread, two jobs. While a turn runs it fails a child that
   * has gone silent (never while a human owes it an answer). Between turns it
   * stops a child left idle — each one is a whole Claude Code process — and
   * the next turn resumes the session from disk.
   */
  private arm(thread: Thread): void {
    if (thread.watchdog) clearTimeout(thread.watchdog);
    thread.watchdog = null;
    if (!thread.proc) return;
    const running = thread.running;
    thread.watchdog = setTimeout(() => {
      thread.watchdog = null;
      if (thread.running !== running || !thread.proc) return;
      if (this.awaitingHuman(thread.id)) { this.arm(thread); return; }
      if (running) {
        this.emit('log', `${thread.id}: no output for ${Math.round(CLAUDE_TIMING.turnSilenceMs / 60_000)} min; stopping the child`);
        this.terminate(thread, `Claude produced no output for ${Math.round(CLAUDE_TIMING.turnSilenceMs / 60_000)} minutes and was stopped`);
      } else {
        this.terminate(thread, 'idle');
      }
    }, running ? CLAUDE_TIMING.turnSilenceMs : CLAUDE_TIMING.childIdleMs);
    thread.watchdog.unref?.();
  }

  private awaitingHuman(threadId: string): boolean {
    for (const approval of this.approvals.values()) if (approval.threadId === threadId) return true;
    for (const question of this.questions.values()) if (question.threadId === threadId) return true;
    return false;
  }

  private onProcExit(thread: Thread, code: number | null, proc?: ChildProcessWithoutNullStreams): void {
    // An exit from a child that has already been replaced is old news.
    if (proc && thread.proc && thread.proc !== proc) return;
    if (thread.proc) thread.proc = null;
    thread.buffer = '';
    const interrupted = thread.interrupting !== null;
    const ending = thread.ending;
    thread.ending = null;
    this.clearTimers(thread);
    // Answers can no longer reach this process — drop its parked approvals.
    for (const [id, approval] of this.approvals) {
      if (approval.threadId === thread.id) {
        this.approvals.delete(id);
        this.broadcast('tiller/approvalResolved', { id, decision: 'abandoned' });
      }
    }
    for (const [id, question] of this.questions) {
      if (question.threadId !== thread.id) continue;
      this.questions.delete(id);
      this.broadcast('tiller/clarifyResolved', { id, reason: 'abandoned' });
    }
    thread.liveBlocks.clear();
    thread.inputs = 0;
    if (thread.running) {
      thread.running = false;
      const turnId = thread.activeTurnId;
      thread.activeTurnId = null;
      this.broadcast('turn/completed', {
        threadId: thread.id,
        turn: interrupted
          ? { id: turnId, status: 'interrupted' }
          : {
              id: turnId,
              status: 'failed',
              error: { message: ending && ending !== 'idle' ? ending : `claude exited (code ${code ?? 'null'}) before finishing the turn` },
            },
      });
    }
  }

  // ------------------------------------------------------------------ turns

  startTurn(
    threadId: string,
    text: string,
    imagePaths: string[] = [],
    clientId?: string,
  ): { turnId: string } {
    const thread = this.threads.get(threadId) ?? this.adoptThread(threadId);
    if (thread.running) throw new HttpError(409, 'busy', true, 'Claude is still working on the previous message.');

    this.ensureProc(thread);
    // Attached images ride as path references — claude reads them itself.
    const body = [
      text,
      ...imagePaths.map((p) => `[attached image: ${p} — read it with the Read tool]`),
    ]
      .filter(Boolean)
      .join('\n');
    // Written before any state moves: a message that never reached the child
    // must not leave a turn marked running that nothing will ever finish.
    // Output arrives on a later tick, so the started/echo events below still
    // precede everything the child says. The transcript keeps this uuid on the
    // prompt's entry: the echo is named by it, so a re-read after a helm
    // restart lands on the row clients hold (transcriptIds).
    const uuid = randomUUID();
    const sent = this.send(thread, {
      type: 'user',
      uuid,
      parent_tool_use_id: null,
      session_id: thread.sessionId,
      message: { role: 'user', content: [{ type: 'text', text: body }] },
    });
    if (!sent) throw new HttpError(503, 'unavailable', true, 'Claude could not take the message; try again.');

    const turnId = `${thread.id}-turn-${++thread.turnSeq}`;
    thread.activeTurnId = turnId;
    thread.running = true;
    thread.inputs = 1;
    thread.updatedAt = Date.now();
    if (!thread.name) thread.name = text.slice(0, 64) || 'claude thread';
    this.arm(thread);

    this.broadcast('turn/started', { threadId: thread.id, turn: { id: turnId } });

    // Echo the user message so it survives hydration; the clientId lets the
    // client swap its optimistic bubble for this one instead of doubling up.
    this.itemCompleted(thread, {
      type: 'userMessage',
      id: transcriptIds.prompt(thread.id, uuid) ?? `${turnId}-user`,
      ...(clientId ? { clientId } : {}),
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...imagePaths.map((p) => ({ type: 'localImage', path: p })),
      ],
    });
    return { turnId };
  }

  /**
   * Inject guidance into the running turn without stopping it. In
   * `-p --input-format stream-json`, a second user message written mid-turn
   * is queued and lands at the next tool boundary of the SAME turn; a
   * pure-text turn takes it as the next turn automatically (verified on
   * claude 2.1.247). The `uuid` stamp makes the message addressable in the
   * CLI's command_lifecycle frames.
   */
  steer(threadId: string, text: string, clientId?: string, expectedTurnId?: string): void {
    const thread = this.threads.get(threadId);
    if (!thread?.proc || !thread.running) {
      throw new HttpError(409, 'conflict', false, 'No running turn to steer — send it as a normal message.');
    }
    if (expectedTurnId && thread.activeTurnId && expectedTurnId !== thread.activeTurnId) {
      throw new HttpError(409, 'conflict', false, 'That turn already ended — send the guidance as a new message.');
    }
    // A real uuid for the CLI: the transcript keeps it (on the prompt's entry,
    // or as a queued prompt's `source_uuid`) and the echo is named by it. A
    // client id that is no uuid stays the echo's clientId alone.
    const uuid = clientId && CLAUDE_UUID.test(clientId) ? clientId : randomUUID();
    const sent = this.send(thread, {
      type: 'user',
      uuid,
      parent_tool_use_id: null,
      session_id: thread.sessionId,
      message: { role: 'user', content: [{ type: 'text', text }] },
    });
    if (!sent) throw new HttpError(409, 'conflict', false, 'Claude is no longer running — send it as a normal message.');
    // One more input the turn owes an answer to; see onResult.
    thread.inputs += 1;
    thread.updatedAt = Date.now();

    // Echo the steered message so it survives hydration and other clients
    // see the injection where it happened.
    this.itemCompleted(thread, {
      type: 'userMessage',
      id: transcriptIds.prompt(thread.id, uuid) ?? `${thread.activeTurnId ?? thread.id}-steer-${uuid.slice(0, 8)}`,
      ...(clientId ? { clientId } : {}),
      steered: true,
      content: [{ type: 'text', text }],
    });
  }

  /**
   * Ask the child to stop the running turn. A child that never answers with a
   * result is ended after a short grace, and the turn closes as interrupted
   * either way — Stop must not depend on the child cooperating.
   */
  interrupt(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread?.proc || !thread.running) return;
    const sent = this.send(thread, {
      type: 'control_request',
      request_id: `int-${randomUUID()}`,
      request: { subtype: 'interrupt' },
    });
    if (thread.interrupting) return;
    thread.interrupting = setTimeout(() => {
      if (thread.running) this.terminate(thread, 'interrupted');
    }, sent ? CLAUDE_TIMING.interruptGraceMs : 0);
    thread.interrupting.unref?.();
  }

  setName(threadId: string, name: string): void {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    thread.name = name;
    this.broadcast('thread/name/updated', { threadId, name });
  }

  archive(threadId: string): void {
    if (this.saved.delete(threadId)) this.persistSaved();
    const thread = this.threads.get(threadId);
    if (!thread) return;
    this.clearTimers(thread);
    const proc = thread.proc;
    thread.proc = null;
    if (proc) {
      try {
        proc.stdin.end();
        proc.kill('SIGTERM');
      } catch {
        /* going away regardless */
      }
    }
    this.threads.delete(threadId);
  }

  /** Session-only hydration: the items this server process has seen. */
  resumeThread(threadId: string): { id: string; cwd: string | null; name: string | null; turns: unknown[] } {
    const thread = this.threads.get(threadId) ?? this.adoptThread(threadId);
    thread.touchedAt = Date.now();
    return {
      id: thread.id,
      cwd: thread.cwd,
      name: thread.name,
      turns: thread.items.length
        ? [{ id: thread.activeTurnId ?? `${thread.id}-turn-${thread.turnSeq}`, status: 'completed', items: thread.items }]
        : [],
    };
  }

  // -------------------------------------------------------------- approvals

  /** `content` fills an elicitation form a client collected; without it an accept sends the schema's defaults. */
  resolveApproval(id: number, decision: string, content?: Record<string, unknown>): void {
    const approval = this.approvals.get(id);
    if (!approval) throw new Error(`No pending claude approval ${id}`);
    this.approvals.delete(id);

    const thread = this.threads.get(approval.threadId);
    const allow = decision === 'accept' || decision === 'acceptForSession'
      || decision === 'approved' || decision === 'approvedForSession';
    const forSession = decision === 'acceptForSession' || decision === 'approvedForSession';

    // An MCP elicitation answers with an action (the MCP ElicitResult), never a
    // permission behavior: the CLI rejects anything else and the tool fails.
    const ask = approval.elicitation;
    const response = ask
      ? allow
        ? ask.mode === 'url'
          ? { action: 'accept' }
          : { action: 'accept', content: content && typeof content === 'object' && !Array.isArray(content) ? content : elicitationDefaults(ask.schema) }
        : { action: decision === 'cancel' || decision === 'abort' ? 'cancel' : 'decline' }
      : allow
      ? {
          behavior: 'allow',
          updatedInput: (approval.params.input as Record<string, unknown>) ?? {},
          // "Session" adopts claude's own suggestion (e.g. setMode acceptEdits)
          // when it offered one — that is what makes the grant stick.
          ...(forSession && Array.isArray(approval.suggestions) && approval.suggestions.length
            ? { updatedPermissions: approval.suggestions }
            : {}),
        }
      : { behavior: 'deny', message: 'Denied from Tiller.' };

    if (!allow && !ask && approval.toolUseId) thread?.declinedTools.add(approval.toolUseId);

    const sent = thread !== undefined && this.send(thread, {
      type: 'control_response',
      response: { subtype: 'success', request_id: approval.requestId, response },
    });
    if (!sent) {
      // The child died between the request and the tap: nothing can carry the
      // decision, so say so instead of reporting it applied.
      this.broadcast('tiller/approvalResolved', { id, decision: 'abandoned' });
      throw new Error('Claude is no longer running; that approval has expired.');
    }
    this.broadcast('tiller/approvalResolved', { id, decision });
  }

  // ------------------------------------------------------------ the mapper

  private onEvent(thread: Thread, event: any): void {
    thread.updatedAt = Date.now();
    if (thread.running) thread.watchdog?.refresh();
    if (event?.type === 'stream_event' || event?.type === 'assistant' || event?.type === 'control_request') {
      // The child kept working after a held result: the steered message is
      // being answered inside this same turn, so the turn stays open.
      if (thread.held) {
        clearTimeout(thread.held.timer);
        thread.held = null;
      } else if (!thread.running && event?.type === 'stream_event' && event.event?.type === 'message_start') {
        // A new model response with no turn open: the CLI is answering a
        // steer it queued past the end of the last turn. Give it a turn of
        // its own instead of streaming items no turn owns.
        this.continueTurn(thread);
      }
    }
    if ((event?.type === 'stream_event' || event?.type === 'assistant') && this.progressShown.delete(thread.id)) {
      // The model is answering again: the retry line it showed is over.
      this.broadcast('tiller/turnProgress', { threadId: thread.id, turnId: thread.activeTurnId, kind: 'retry', message: null });
    }
    switch (event?.type) {
      case 'system':
        return this.onSystem(thread, event);

      case 'control_cancel_request':
        return this.onControlCancel(thread, event);

      case 'stream_event':
        return this.onStreamEvent(thread, event.event ?? {});

      case 'assistant':
        return this.onAssistant(thread, event.message ?? {});

      case 'user':
        return this.onToolResults(thread, event.message ?? {});

      case 'control_request':
        return this.onControlRequest(thread, event);

      case 'control_response':
        return; // acks for our own interrupt requests

      case 'result':
        return this.onResult(thread, event);

      default:
        return;
    }
  }

  /**
   * `system` lines. Most are bookkeeping (init, hooks, task lifecycle, session
   * state); the ones below are content the owner would otherwise never see —
   * a compaction, a slash command's output, a warning, a retrying API — or
   * correct how a tool row ends.
   */
  private onSystem(thread: Thread, event: any): void {
    switch (event?.subtype) {
      case 'compact_boundary':
        // The same row codex's own compaction item renders as.
        this.itemCompleted(thread, { type: 'contextCompaction', id: this.liveOnlyId(thread, event) });
        return;

      case 'local_command_output': {
        // A slash command (/context, /cost, …) answers here, not in a reply.
        const text = plainNotice(event.content, 32_768);
        if (text) this.itemCompleted(thread, { type: 'agentMessage', id: this.liveOnlyId(thread, event), text });
        return;
      }

      case 'informational':
        // 'info' lines are transcript-mode only in the CLI too. Progress lines
        // for one tool share its `tool_use_id`: they update one row.
        if (event.level === 'info') return;
        return this.notice(thread, event.content, typeof event.level === 'string' ? event.level : 'notice',
          typeof event.tool_use_id === 'string' && event.tool_use_id ? `${thread.id}-note-${event.tool_use_id}` : this.liveOnlyId(thread, event));

      case 'model_refusal_fallback':
      case 'model_refusal_no_fallback':
        return this.notice(thread, event.content, 'warning', this.liveOnlyId(thread, event));

      case 'api_retry': {
        const attempt = Number(event.attempt);
        const max = Number(event.max_retries);
        const wait = Math.round(Number(event.retry_delay_ms) / 1000);
        const why = event.error_status ?? (typeof event.error === 'string' ? event.error : null);
        const message = `API retry${Number.isFinite(attempt) ? ` ${attempt}${Number.isFinite(max) ? `/${max}` : ''}` : ''}`
          + `${Number.isFinite(wait) && wait > 0 ? ` in ${wait}s` : ''}${why !== null && why !== undefined ? ` (${String(why).slice(0, 40)})` : ''}`;
        this.progressShown.add(thread.id);
        this.broadcast('tiller/turnProgress', { threadId: thread.id, turnId: thread.activeTurnId, kind: 'retry', message });
        return;
      }

      case 'permission_denied':
        // Denied by a rule, the mode or the classifier, not by a failure: the
        // tool row should read as declined.
        if (typeof event.tool_use_id === 'string' && thread.liveTools.has(event.tool_use_id)) {
          thread.declinedTools.add(event.tool_use_id);
        }
        return;

      case 'elicitation_complete':
        // A URL elicitation finished out of band (the owner signed in elsewhere).
        for (const [id, approval] of this.approvals) {
          if (approval.threadId !== thread.id || !approval.elicitation?.elicitationId) continue;
          if (approval.elicitation.elicitationId !== event.elicitation_id) continue;
          this.approvals.delete(id);
          this.broadcast('tiller/approvalResolved', { id, decision: 'completed' });
        }
        return;

      default:
        return; // init, hooks, task lifecycle, session state, notifications
    }
  }

  /** A warning or notice the CLI raised mid-turn, as a quiet row in the transcript. */
  private notice(thread: Thread, content: unknown, level: string, id?: string): void {
    const text = plainNotice(content);
    if (!text) return;
    this.itemCompleted(thread, { type: 'tiller/sys', id: id ?? this.liveOnlyId(thread), kind: 'notice', level, text });
  }

  /**
   * A row no transcript reading will produce (a system line, a slash command's answer): named by
   * the CLI event's own uuid when it has one, else numbered — with this process's boot tag, so a
   * restarted helm's first row does not land on one an earlier process numbered alike.
   */
  private liveOnlyId(thread: Thread, event?: any): string {
    return transcriptIds.system(thread.id, event?.uuid) ?? `${thread.id}-i${BOOT_TAG}-${++thread.itemSeq}`;
  }

  /**
   * The CLI withdrew one of its own prompts (the turn was interrupted, the
   * call that drew it ended, another answer won). Its dock entries go too:
   * answering them would do nothing, and a parked prompt keeps the silence
   * watchdog from ever failing a turn that then stalls.
   */
  private onControlCancel(thread: Thread, event: any): void {
    const requestId = typeof event?.request_id === 'string' ? event.request_id : '';
    if (!requestId) return;
    for (const [id, approval] of this.approvals) {
      if (approval.threadId !== thread.id || approval.requestId !== requestId) continue;
      this.approvals.delete(id);
      this.broadcast('tiller/approvalResolved', { id, decision: 'cancelled' });
    }
    for (const [id, question] of this.questions) {
      if (question.threadId !== thread.id || question.group.requestId !== requestId) continue;
      this.questions.delete(id);
      this.broadcast('tiller/clarifyResolved', { id, reason: 'cancelled' });
    }
  }

  /**
   * An MCP server asking the owner something (`elicitation`): a sign-in URL to
   * open or a form to confirm. It parks in the approval dock under codex's own
   * method name, so both clients already offer allow/deny for it.
   */
  private onElicitation(thread: Thread, event: any, request: any): void {
    const mode = request.mode === 'url' ? 'url' : 'form';
    const schema = request.requested_schema && typeof request.requested_schema === 'object' && !Array.isArray(request.requested_schema)
      ? request.requested_schema as Record<string, unknown> : null;
    const serverName = String(request.mcp_server_name ?? 'mcp');
    const message = plainNotice(request.message) || plainNotice(request.title) || `${serverName} asks for input`;
    const url = typeof request.url === 'string' ? request.url : null;
    const params: Record<string, unknown> = {
      threadId: thread.id,
      turnId: thread.activeTurnId,
      cwd: thread.cwd,
      serverName,
      mode,
      message,
      ...(url ? { url } : {}),
      ...(schema ? { requestedSchema: schema } : {}),
      ...(typeof request.elicitation_id === 'string' ? { elicitationId: request.elicitation_id } : {}),
      reason: `${serverName}: ${message}${url ? ` — ${url}` : ''}`,
    };
    const approval = {
      id: this.nextApprovalId++,
      method: 'mcpServer/elicitation/request',
      params,
      receivedAt: new Date().toISOString(),
      threadId: thread.id,
      requestId: String(event?.request_id ?? ''),
      toolUseId: '',
      suggestions: null,
      elicitation: { mode, schema, elicitationId: typeof request.elicitation_id === 'string' ? request.elicitation_id : null },
    };
    this.approvals.set(approval.id, approval);
    this.broadcast('tiller/approvalRequested', { id: approval.id, method: approval.method, params, receivedAt: approval.receivedAt });
  }

  /** Partial-message chunks — live typing for text and thinking blocks. */
  private onStreamEvent(thread: Thread, ev: any): void {
    switch (ev?.type) {
      case 'message_start':
        // Its blocks are named after it: a transcript reader names them alike (transcriptIds).
        thread.messageId = typeof ev.message?.id === 'string' && ev.message.id ? ev.message.id : null;
        return;

      case 'message_stop':
        // A block no message names is numbered, never filed under the last one's id.
        thread.messageId = null;
        return;

      case 'content_block_start': {
        const kind = ev.content_block?.type;
        if (kind !== 'text' && kind !== 'thinking') return;
        const itemId = transcriptIds.block(thread.id, thread.messageId, ev.index ?? 0) ?? this.liveOnlyId(thread);
        thread.liveBlocks.set(ev.index ?? 0, { itemId, kind });
        this.itemStarted(
          thread,
          kind === 'text'
            ? { type: 'agentMessage', id: itemId, text: '' }
            : { type: 'reasoning', id: itemId, content: [] },
        );
        return;
      }

      case 'content_block_delta': {
        const block = thread.liveBlocks.get(ev.index ?? 0);
        if (!block) return;
        const delta = ev.delta ?? {};
        if (block.kind === 'text' && typeof delta.text === 'string' && delta.text) {
          const item = thread.items.find((i) => i.id === block.itemId);
          if (item) item.text = `${item.text ?? ''}${delta.text}`;
          this.broadcast('item/agentMessage/delta', {
            threadId: thread.id,
            itemId: block.itemId,
            delta: delta.text,
          });
        } else if (block.kind === 'thinking' && typeof delta.thinking === 'string' && delta.thinking) {
          const item = thread.items.find((i) => i.id === block.itemId);
          if (item) {
            const parts = Array.isArray(item.content) ? [...(item.content as string[])] : [''];
            parts[0] = `${parts[0] ?? ''}${delta.thinking}`;
            item.content = parts;
          }
          this.broadcast('item/reasoning/textDelta', {
            threadId: thread.id,
            itemId: block.itemId,
            contentIndex: 0,
            delta: delta.thinking,
          });
        }
        return;
      }

      case 'content_block_stop': {
        const block = thread.liveBlocks.get(ev.index ?? 0);
        if (!block) return;
        thread.liveBlocks.delete(ev.index ?? 0);
        const item = thread.items.find((i) => i.id === block.itemId);
        if (item) this.itemCompleted(thread, item);
        return;
      }

      default:
        return;
    }
  }

  /** Complete assistant messages — the only place tool_use input is whole. */
  private onAssistant(thread: Thread, message: any): void {
    const messageId = typeof message?.id === 'string' && message.id ? message.id : null;
    for (const blockRaw of message?.content ?? []) {
      const block = blockRaw ?? {};
      // Each one delivers the next block of its API message: its index there,
      // as a transcript reader counts the entries (transcriptIds).
      const index = messageId ? nextBlockIndex(thread.blockCounts, messageId) : -1;

      // Refusals (and other non-streamed messages) arrive here WHOLE, with no
      // stream_events — dropping them left the turn looking blank forever.
      // Normal streamed text also echoes here: it streamed under this id, or
      // (from a CLI that names no message) it says what the last reply says.
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        const id = transcriptIds.block(thread.id, messageId, index);
        const lastMessage = [...thread.items].reverse()
          .find((item) => item.type === 'agentMessage') as { text?: string } | undefined;
        const streamed = (id !== null && thread.items.some((item) => item.id === id)) || lastMessage?.text === block.text;
        if (!streamed) {
          this.itemCompleted(thread, {
            type: 'agentMessage',
            id: id ?? this.liveOnlyId(thread),
            text: block.text,
          });
        }
        continue;
      }

      if (block.type !== 'tool_use' || !block.id) continue;
      if (thread.liveTools.has(block.id)) continue;

      const meta = this.toolItem(thread, block.id, block.name ?? 'tool', block.input ?? {});
      thread.liveTools.set(block.id, meta);
      this.itemStarted(thread, meta.item);
    }
  }

  /** A tool call's row, named by its `tool_use` id as every transcript reading names it. */
  private toolItem(thread: Thread, toolUseId: unknown, tool: string, input: any): ToolMeta {
    return toolItemFor(transcriptIds.tool(thread.id, toolUseId) ?? this.liveOnlyId(thread), tool, input);
  }

  /** Tool results echo back as user messages — close the matching item. */
  private onToolResults(thread: Thread, message: any): void {
    const content = message?.content;
    if (!Array.isArray(content)) return;
    for (const partRaw of content) {
      const part = partRaw ?? {};
      if (part.type !== 'tool_result' || !part.tool_use_id) continue;
      const meta = thread.liveTools.get(part.tool_use_id);
      if (!meta) continue;
      thread.liveTools.delete(part.tool_use_id);

      const declined = thread.declinedTools.delete(part.tool_use_id);
      const failed = part.is_error === true && !declined;
      const status = declined ? 'declined' : failed ? 'failed' : 'completed';
      const output = oneLineText(part.content).slice(0, 8000);

      if (meta.itemType === 'commandExecution') {
        this.itemCompleted(thread, {
          ...meta.item,
          status,
          aggregatedOutput: declined ? '' : output,
          ...(declined ? {} : { exitCode: failed ? 1 : 0 }),
        });
      } else if (meta.itemType === 'fileChange' || meta.itemType === 'plan') {
        this.itemCompleted(thread, { ...meta.item, status });
      } else {
        this.itemCompleted(thread, {
          ...meta.item,
          status,
          result: { content: output.slice(0, 2000) },
        });
      }
      // The picture the agent just looked at, right under the step that fetched it.
      if (!declined && !failed) {
        const images = toolResultImages(part.content, meta, Date.now(), toolImageIds(thread.id, part.tool_use_id, () => this.liveOnlyId(thread)));
        for (const image of settleInlineImages(images)) this.itemCompleted(thread, image);
      }
    }
  }

  private onControlRequest(thread: Thread, event: any): void {
    const request = event?.request ?? {};
    // An error reply to an elicitation fails the MCP server's call; the SDK's
    // own default without a handler is a plain decline. Ask the owner instead.
    if (request.subtype === 'elicitation') return this.onElicitation(thread, event, request);
    if (request.subtype !== 'can_use_tool') {
      // Anything we don't understand gets an honest error back, so claude
      // fails the tool instead of hanging forever on a silent channel.
      this.send(thread, {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: event?.request_id,
          error: `tiller does not handle ${request.subtype ?? 'this request'}`,
        },
      });
      return;
    }

    const tool = String(request.tool_name ?? 'tool');
    const input = request.input ?? {};

    // AskUserQuestion is a question, not a permission — route it to the
    // clarify dock so the human actually sees the options and answers them.
    if (tool === 'AskUserQuestion') {
      const asked = (Array.isArray(input.questions) ? input.questions : [])
        .filter((q: any) => typeof q?.question === 'string' && q.question);
      if (asked.length) {
        const group = {
          requestId: String(event.request_id ?? ''),
          input: input as Record<string, unknown>,
          answers: new Map<number, { question: string; value: string }>(),
          total: asked.length,
        };
        for (const q of asked) {
          const id = this.nextQuestionId++;
          const choices = (Array.isArray(q.options) ? q.options : [])
            .map((o: any) => String(o?.label ?? '')).filter(Boolean);
          const entry = {
            id,
            threadId: thread.id,
            question: String(q.question),
            choices,
            multiSelect: q.multiSelect === true,
            group,
          };
          this.questions.set(id, entry);
          this.broadcast('tiller/clarifyRequested', {
            id,
            threadId: thread.id,
            question: entry.question,
            choices: choices.length ? choices : null,
            multiSelect: entry.multiSelect,
          });
        }
        return;
      }
      // Malformed question set — fail the tool honestly rather than hang.
      this.send(thread, {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: event?.request_id,
          response: { behavior: 'deny', message: 'Tiller could not render this question.' },
        },
      });
      return;
    }

    const method =
      tool === 'Bash'
        ? 'item/commandExecution/requestApproval'
        : tool === 'Write' || tool === 'Edit' || tool === 'NotebookEdit'
          ? 'item/fileChange/requestApproval'
          : tool === 'ExitPlanMode'
            ? 'item/plan/requestApproval'
            : 'item/mcpToolCall/requestApproval';

    const params: Record<string, unknown> = {
      threadId: thread.id,
      turnId: thread.activeTurnId,
      cwd: thread.cwd,
      reason: plainNotice(request.description) || plainNotice(request.title) || tool,
      input,
      // Why the CLI escalated to a human (a rule, the classifier, a safety check).
      ...(plainNotice(request.decision_reason) ? { decisionReason: plainNotice(request.decision_reason) } : {}),
      ...(typeof request.agent_id === 'string' ? { agentId: request.agent_id } : {}),
    };
    if (tool === 'Bash') params.command = String(input.command ?? '');
    if (tool === 'ExitPlanMode') {
      params.reason = 'Approve the plan';
      if (typeof input.plan === 'string') params.plan = input.plan;
    }
    if (method === 'item/fileChange/requestApproval') {
      params.changes = [{ path: input.file_path ?? input.notebook_path ?? 'file' }];
    }

    const approval = {
      id: this.nextApprovalId++,
      method,
      params,
      receivedAt: new Date().toISOString(),
      threadId: thread.id,
      requestId: String(event.request_id ?? ''),
      toolUseId: typeof request.tool_use_id === 'string' ? request.tool_use_id : '',
      suggestions: request.permission_suggestions ?? null,
    };
    this.approvals.set(approval.id, approval);
    this.broadcast('tiller/approvalRequested', {
      id: approval.id,
      method,
      params,
      receivedAt: approval.receivedAt,
    });
  }

  /** See onEvent: the CLI started answering a message no open turn owns. */
  private continueTurn(thread: Thread): void {
    const turnId = `${thread.id}-turn-${++thread.turnSeq}`;
    thread.activeTurnId = turnId;
    thread.running = true;
    thread.inputs = 1;
    this.arm(thread);
    this.broadcast('turn/started', { threadId: thread.id, turn: { id: turnId } });
  }

  /**
   * A `result` answers one user message. With a steer still queued in the CLI
   * (inputs left over), the CLI may answer it next as a turn of its own — or it
   * already folded it in at a tool boundary and nothing more is coming. Hold
   * the result briefly: more output keeps this turn open (onEvent), silence
   * closes it. An interrupt always closes at once.
   */
  private onResult(thread: Thread, event: any): void {
    if (!thread.running) {
      // No turn is open: background-task completions the CLI answered on its
      // own each get a result (all but the last empty, `num_turns: 0`), and a
      // result can trail a turn the helm already ended. Nothing to close —
      // a `turn/completed` here would name no turn at all.
      return;
    }
    if (thread.held) {
      clearTimeout(thread.held.timer);
      thread.held = null;
    }
    thread.inputs = Math.max(0, thread.inputs - 1);
    // Current CLIs say outright how many sends are still queued; 0 means a
    // steer was already folded into this turn, so there is nothing to wait for.
    if (event?.queued_turn_count === 0) thread.inputs = 0;
    if (thread.inputs > 0 && thread.running && !thread.interrupting) {
      const timer = setTimeout(() => {
        if (thread.held?.timer !== timer) return;
        thread.held = null;
        thread.inputs = 0;
        this.closeTurn(thread, event);
      }, CLAUDE_TIMING.queuedInputGraceMs);
      timer.unref?.();
      thread.held = { event, timer };
      return;
    }
    thread.inputs = 0;
    this.closeTurn(thread, event);
  }

  private closeTurn(thread: Thread, event: any): void {
    if (thread.interrupting) clearTimeout(thread.interrupting);
    thread.interrupting = null;
    thread.running = false;
    const turnId = thread.activeTurnId;
    thread.activeTurnId = null;
    this.arm(thread);

    // Close any block that never got its stop event.
    for (const [, block] of thread.liveBlocks) {
      const item = thread.items.find((i) => i.id === block.itemId);
      if (item) this.itemCompleted(thread, item);
    }
    thread.liveBlocks.clear();

    // A finished (or interrupted) turn can't answer its own docks — clear
    // this thread's pending approvals and questions so nothing lingers.
    for (const [id, approval] of this.approvals) {
      if (approval.threadId !== thread.id) continue;
      this.approvals.delete(id);
      this.broadcast('tiller/approvalResolved', { id, decision: 'expired' });
    }
    for (const [id, question] of this.questions) {
      if (question.threadId !== thread.id) continue;
      this.questions.delete(id);
      this.broadcast('tiller/clarifyResolved', { id });
    }

    if (this.progressShown.delete(thread.id)) {
      this.broadcast('tiller/turnProgress', { threadId: thread.id, turnId, kind: 'retry', message: null });
    }

    const status = resultStatus(event);
    const failed = status === 'failed';

    const usage = event?.usage ?? null;
    if (usage) {
      const input = usage.input_tokens ?? 0;
      const cached = usage.cache_read_input_tokens ?? 0;
      const output = usage.output_tokens ?? 0;
      this.broadcast('thread/tokenUsage/updated', {
        threadId: thread.id,
        tokenUsage: {
          total: {
            totalTokens: input + cached + output,
            inputTokens: input,
            cachedInputTokens: cached,
            outputTokens: output,
          },
          modelContextWindow: null,
        },
      });
    }

    this.broadcast('turn/completed', {
      threadId: thread.id,
      turn: {
        id: turnId,
        status,
        ...(failed ? { error: { message: resultFailure(event) } } : {}),
      },
    });
  }

  dispose(): void {
    for (const thread of this.threads.values()) {
      this.clearTimers(thread);
      const proc = thread.proc;
      thread.proc = null;
      if (proc) {
        try {
          proc.stdin.end();
          proc.kill('SIGTERM');
        } catch {
          /* shutting down anyway */
        }
      }
    }
  }
}
