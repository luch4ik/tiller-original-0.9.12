/**
 * The slice of the codex app-server protocol that Tiller renders, plus the
 * app-level vocabulary built on top of it (run phases, approval modes,
 * connection states).
 *
 * Exact protocol types can be regenerated any time with
 * `codex app-server generate-ts --out <dir>` — we deliberately keep loose
 * index signatures so an unknown item variant degrades to a labelled row
 * instead of a crash.
 */

// ------------------------------------------------------------------- items

export type UserInputPart =
  | { type: 'text'; text: string; text_elements?: unknown[] }
  | { type: 'image'; url: string }
  | { type: 'localImage'; path: string }
  | { type: string; [key: string]: unknown };

export type FileUpdateChange = {
  path?: string;
  /** May arrive as a string or a tagged object like `{type:"update"}`. */
  kind?: unknown;
  diff?: string;
  unifiedDiff?: string;
  [key: string]: unknown;
};

/** Loose item — every variant carries `type` + `id`; the rest is per-type. */
export type TItem = {
  type: string;
  id: string;
  [key: string]: unknown;
};

/** Synthetic rows Tiller injects into the transcript (never sent to codex). */
export const SYS_TYPE = 'tiller/sys';
export type SysKind = 'interrupted' | 'compacted' | 'review-start' | 'review-end';

// -------------------------------------------------------------- approvals

export type Approval = {
  id: number;
  method: string;
  params: {
    threadId?: string;
    turnId?: string;
    itemId?: string;
    command?: string | null;
    cwd?: string | null;
    reason?: string | null;
    grantRoot?: string | null;
    changes?: { path?: string }[];
    [key: string]: unknown;
  };
  receivedAt: string;
  /** Local clock when this tab learned of it (see `prompts` in store.ts). */
  seenAt?: number;
};

/**
 * The agent asking the human a question mid-run (Hermes' clarify tool,
 * Claude's AskUserQuestion). The run is parked until it is answered, so a
 * question that never renders is a turn that hangs in silence.
 */
export type Clarify = {
  id: number;
  threadId: string | null;
  question: string;
  /** Offered answers, none of them preselected; null means free text only. */
  choices: string[] | null;
  multiSelect: boolean;
  /** The question's short label (AskUserQuestion `header`), when the helm sends one. */
  header?: string;
  /** What each choice means, by label — only for choices that carry one. */
  details?: Record<string, string>;
  /** Local clock when this tab learned of it (see `prompts` in store.ts). */
  seenAt?: number;
};

/** A wire `tiller/clarifyRequested` (or `/api/clarifies` row), or null when malformed. */
export function parseClarify(value: unknown): Clarify | null {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  if (!raw || typeof raw.id !== 'number' || !Number.isFinite(raw.id)) return null;
  const choices = Array.isArray(raw.choices)
    ? raw.choices.filter((choice): choice is string => typeof choice === 'string' && choice.trim() !== '')
    : [];
  // Optional (helms since 2026-10-24): `header`, and `options: [{ label, description }]` beside `choices`.
  const details: Record<string, string> = {};
  if (Array.isArray(raw.options)) {
    for (const option of raw.options as Array<Record<string, unknown> | null>) {
      if (typeof option?.label === 'string' && typeof option.description === 'string' && option.description.trim() && choices.includes(option.label)) {
        details[option.label] = option.description;
      }
    }
  }
  const header = typeof raw.header === 'string' ? raw.header.trim() : '';
  return {
    id: raw.id,
    threadId: typeof raw.threadId === 'string' && raw.threadId ? raw.threadId : null,
    question: typeof raw.question === 'string' ? raw.question : '',
    choices: choices.length ? choices : null,
    multiSelect: raw.multiSelect === true,
    ...(header ? { header } : {}),
    ...(Object.keys(details).length ? { details } : {}),
  };
}

/** Laptop prompts reach a VPS helm under ids at or below this (laptopBridge.ts). */
export const LAPTOP_PROMPT_OFFSET = 1_000_000_000_000;

/** A prompt list as the helm answered it; `partial` when the laptop's share is its last report, not a fresh one. */
export type PromptSnapshot<T> = { rows: T[]; partial: boolean };

/**
 * The prompts a refresh should leave on screen. A partial list (the laptop
 * missed the helm's deadline) is no proof that the laptop prompts this tab
 * holds were answered: they stay until a complete list or their resolution.
 */
export function withHeldLaptopPrompts<T extends { id: number }>(list: PromptSnapshot<T>, held: readonly T[]): T[] {
  if (!list.partial) return list.rows;
  const listed = new Set(list.rows.map((row) => row.id));
  return [...list.rows, ...held.filter((prompt) => prompt.id <= -LAPTOP_PROMPT_OFFSET && !listed.has(prompt.id))];
}

export type Verdict = 'once' | 'session' | 'deny';

/**
 * Codex speaks two decision vocabularies depending on the request family:
 * v2 `item/….../requestApproval` wants accept/decline, the legacy
 * `execCommandApproval`/`applyPatchApproval` pair wants approved/denied.
 * We pick per-method; the server (appserver.ts `approvalResponse`) then builds
 * each family's real response — permissions grants, elicitation actions and
 * legacy snake_case decisions — so older clients sending either word still work.
 */
export function decisionFor(method: string, verdict: Verdict): string {
  const v2 = method.startsWith('item/') || method.startsWith('mcpServer/');
  switch (verdict) {
    case 'once':
      return v2 ? 'accept' : 'approved';
    case 'session':
      return v2 ? 'acceptForSession' : 'approvedForSession';
    case 'deny':
      return v2 ? 'decline' : 'denied';
  }
}

// ------------------------------------------------------------------ modes

/**
 * Approval-mode presets — the four postures peers ship (Plan / Default /
 * Auto-Edit / YOLO), mapped onto codex's real `approvalPolicy` + sandbox.
 * Sent per-turn, so switching applies from the very next message.
 */
export type ModeId = 'read' | 'ask' | 'auto' | 'full';

export type Mode = {
  id: ModeId;
  label: string;
  glyph: string;
  blurb: string;
  /** `AskForApproval` */
  approvalPolicy: string;
  /** `SandboxMode` for thread/start. */
  sandbox: string;
  /** `SandboxPolicy` for per-turn overrides. */
  sandboxPolicy: Record<string, unknown>;
  danger?: boolean;
};

export const MODES: Mode[] = [
  {
    id: 'read',
    label: 'Read',
    glyph: '◇',
    blurb: 'Look, don’t touch. Every write or command needs a yes.',
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  },
  {
    id: 'ask',
    label: 'Ask',
    glyph: '?',
    blurb: 'Asks before anything it can’t prove is harmless.',
    approvalPolicy: 'untrusted',
    sandbox: 'workspace-write',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  },
  {
    id: 'auto',
    label: 'Auto',
    glyph: '»',
    blurb: 'Works freely inside the workspace, asks to leave it.',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  },
  {
    id: 'full',
    label: 'Full',
    glyph: '!',
    blurb: 'No sandbox, no questions. The machine is its own.',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    sandboxPolicy: { type: 'dangerFullAccess' },
    danger: true,
  },
];

export const DEFAULT_MODE: ModeId = 'auto';

export function modeById(id: string | null | undefined): Mode {
  return MODES.find((mode) => mode.id === id) ?? MODES[2];
}

// ------------------------------------------------------------------ misc

export type Usage = {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  contextWindow?: number | null;
};

export type RateLimits = {
  usedPercent?: number;
  windowMins?: number | null;
  resetsAt?: number | null;
  planType?: string | null;
};

export type ConnState = 'connecting' | 'online' | 'reconnecting' | 'offline';

/** A proxy model that answered a live ping seconds ago — a candidate retry route. */
export type ModelAlternative = { model: string; label: string; ms?: number };

/**
 * `tiller/alternatives` — emitted right after a failed `turn/completed` when
 * the failure was upstream capacity/credentials (402, 401/403, 429, 5xx).
 * `alternatives` are in preference order; retrying resends the same text on
 * the same thread with `turn/start` gaining `model`, which pins the thread.
 */
export type AlternativesParams = {
  threadId: string;
  turnId: string;
  failedModel: string;
  message: string;
  alternatives: ModelAlternative[];
};

/**
 * What failed. Without it every problem read "Turn failed" — a thread that
 * would not open, a fork that was refused, a queued message that would not
 * cancel. Connection trouble has no scope on purpose: it belongs to the
 * connection strip, never to a notice in the transcript.
 */
export type NoticeScope = 'turn' | 'thread' | 'action';

/** What a notice's Retry does — data rather than a closure, so the store stays pure. */
export type NoticeRetry =
  /** Replace-and-retry the failed message on the same thread. */
  | { t: 'resend' }
  /** Re-open a thread whose history failed to load. */
  | { t: 'open'; threadId: string }
  | { t: 'fork'; turnId?: string }
  | { t: 'cancelQueued'; queueId: string }
  | { t: 'stop' };

/** A problem worth a row in the transcript — rendered as a notice with tailored copy. */
export type Notice = {
  kind:
    | 'error'
    | 'context'
    | 'rate-limit'
    | 'auth'
    | 'overloaded'
    | 'not-steerable';
  /** Absent on turn failures from the engine; see `NoticeScope`. */
  scope?: NoticeScope;
  /** Overrides the kind's headline, e.g. "Couldn't open this conversation". */
  title?: string;
  message: string;
  retry?: NoticeRetry;
  /** Pingable routes offered after an upstream failure (see `AlternativesParams`). */
  alternatives?: ModelAlternative[];
  /** The failed turn whose user text a retry resends. */
  retryTurnId?: string;
};

/** Transport failures codex tags with the upstream HTTP status (`{ httpConnectionFailed: { httpStatusCode } }`). */
const HTTP_FAILURES = new Set([
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
]);

function noticeKindForStatus(status: unknown): Notice['kind'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate-limit';
  if (status === 502 || status === 503 || status === 504 || status === 529) return 'overloaded';
  return 'error';
}

/** `codexErrorInfo` (a string, or a one-key tagged object) → the notice it deserves. */
export function noticeFrom(message: string, info: unknown): Notice {
  const tag =
    typeof info === 'string'
      ? info
      : info && typeof info === 'object'
        ? Object.keys(info as object)[0]
        : '';
  if (tag && HTTP_FAILURES.has(tag)) {
    const detail = (info as Record<string, unknown>)[tag];
    const status = detail && typeof detail === 'object' ? (detail as { httpStatusCode?: unknown }).httpStatusCode : undefined;
    return { kind: noticeKindForStatus(status), message };
  }
  switch (tag) {
    case 'contextWindowExceeded':
      return { kind: 'context', message };
    case 'usageLimitExceeded':
    case 'sessionBudgetExceeded':
    case 'rateLimitExceeded':
      return { kind: 'rate-limit', message };
    case 'unauthorized':
      return { kind: 'auth', message };
    case 'serverOverloaded':
    case 'flexUnavailable':
      return { kind: 'overloaded', message };
    case 'activeTurnNotSteerable':
      return { kind: 'not-steerable', message };
    default:
      return { kind: 'error', message };
  }
}

export type ThreadSummary = {
  id: string;
  title: string;
  updatedAt: number;
  cwd: string | null;
  tillerOwned?: boolean;
  /** A run the Hermes scheduler started (`cron_*`): the drawer groups these. */
  scheduled?: boolean;
};

/** Scheduled Hermes runs, by the helm's flag or (older helms) the gateway's session id. */
export function isScheduledThread(thread: Pick<ThreadSummary, 'id' | 'scheduled'>): boolean {
  return thread.scheduled === true || thread.id.startsWith('hermes-cron_');
}

/**
 * Older Hermes pages after a fresh first page: rows already on the first page
 * win, the rest keep their order (the gateway's, newest first). Every row is
 * listed once.
 */
export function mergeThreadPages(first: ThreadSummary[], older: ThreadSummary[]): ThreadSummary[] {
  const seen = new Set(first.map((row) => row.id));
  const rest = older.filter((row) => !seen.has(row.id) && (seen.add(row.id), true));
  return rest.length ? [...first, ...rest] : first;
}

/**
 * What stays paged in when the first page is read again: every Hermes row
 * shown before that the fresh page no longer carries — a newer chat pushes
 * the last one off the first page, into a gap no cursor reads again — then
 * the older pages, minus anything the fresh page now shows.
 */
export function olderAfterRefresh(previousFirst: ThreadSummary[], older: ThreadSummary[], fresh: ThreadSummary[]): ThreadSummary[] {
  const shown = new Set(fresh.map((row) => row.id));
  const kept = [...previousFirst.filter((row) => row.id.startsWith('hermes-')), ...older];
  const seen = new Set<string>();
  return kept.filter((row) => !shown.has(row.id) && !seen.has(row.id) && (seen.add(row.id), true));
}

export type ModelChoice = {
  id: string;
  label: string;
  /** null for codex-native models. */
  provider: string | null;
  /** The proxy pool behind this model, when the proxy discloses it. */
  upstream?: string;
  /** True when that pool has no live keys (fund-dry / breaker open). */
  dry?: boolean;
};

/** ai-proxy key-pool health, joined server-side from its `/health`. */
export type ProxyHealth = {
  reachable: boolean;
  pools: number;
  dry: number;
};

export type StreamEvent = { seq: number; method: string; params: any };

export type QueuedMessage = {
  id: string;
  threadId: string;
  clientId: string;
  text: string;
  createdAt: number;
};

export type TerminalInfo = {
  available: boolean;
  kind: 'tmux' | null;
  label: string | null;
  /** Identity-bound lease for explicitly moving a direct PTY into Tiller. */
  takeover: { pid: number; procStart: number } | null;
};

export type DirEntry = { fileName: string; isDirectory: boolean; isFile: boolean };
