/**
 * The transcript state machine — a pure reducer folding codex notifications
 * (and a few local actions) into render state.
 *
 * Two properties matter at scale:
 *  - upserts are O(1) via an id→index map, because a long session streams
 *    thousands of item updates;
 *  - every thread-scoped event is filtered by threadId, so a turn driven from
 *    another client (or a stray harness) can't hijack the open transcript.
 */
import {
  noticeFrom,
  parseClarify,
  SYS_TYPE,
  type Approval,
  type Clarify,
  type ModelAlternative,
  type Notice,
  type RateLimits,
  type QueuedMessage,
  type StreamEvent,
  type TerminalInfo,
  type TItem,
  type Usage,
} from './protocol';
import { turnElapsedMs } from './turnTiming';
import { deliveryStage } from './turns';
import { itemText } from './itemText';

export type HelmState = {
  threadId: string | null;
  /** Bumps on reset/open, never on adopting a lazily started id, so the stream
   * keeps its mount across the first send instead of flashing. */
  conversation: number;
  threadName: string | null;
  routeLabel: string | null;
  cwd: string | null;
  items: TItem[];
  /** id → index into items. Rebuilt only on hydrate/reset. */
  pos: Record<string, number>;
  runState: 'idle' | 'running';
  activeTurnId: string | null;
  /** Wall-clock ms when the running turn started — drives the elapsed timer. */
  turnStartedAt: number | null;
  /** Item currently producing output — earns focus. */
  activeItemId: string | null;
  /** turnId → provenance and duration (stamped on turn/completed). */
  turnMeta: Record<string, { model: string | null; provider: string | null; elapsedMs: number | null }>;
  /** Transient stream-retry message from codex (`willRetry: true`). */
  retrying: string | null;
  notice: Notice | null;
  usage: Usage | null;
  rateLimits: RateLimits | null;
  /** Every pending approval on the helm; the transcript filters by thread. */
  approvals: Approval[];
  /** Every pending clarifying question on the helm, likewise. */
  clarifies: Clarify[];
  /** `a:<id>` / `c:<id>` → when this tab saw that prompt resolved, so a
   * snapshot fetched before the resolution cannot bring it back. */
  promptsGone: Record<string, number>;
  hydrating: boolean;
  codexDown: { code: number | null } | null;
  /** Claude session live in another terminal — a watched, read-only view. */
  readOnly: boolean;
  /** Messages waiting for that terminal to let go. */
  queued: QueuedMessage[];
  /** Explicit, best-effort terminal injection capability. */
  terminal: TerminalInfo | null;
  /** A local send waiting for the engine's `turn/started` ("Sending…"). */
  submittedAt: number | null;
  /** When the helm answered that send's `turn/start` (it took the message). A
   * history snapshot requested after it that says nothing runs is newer than
   * the send: its turn already came and went. */
  acceptedAt: number | null;
  /** Wall clock of the newest event the engine emitted for the open thread.
   * Pings never reach the store, so silence here is real silence. */
  lastEventAt: number | null;
  /** Wall clock of the newest live run transition (turn started/ended) — a
   * history snapshot requested before it cannot overrule it. */
  runEventAt: number | null;
  /** `tiller/turnStalled`: the helm measured this much model silence; `alive`
   * when the gateway still reports the run in flight (still working, not stuck). */
  stalled: { turnId: string | null; silentForMs: number; at: number; alive?: boolean } | null;
  /** The person pressed Stop and the turn has not settled yet. */
  stop: { at: number; error: string | null } | null;
  /** The model the open thread runs, as its history reported it. */
  threadModel: string | null;
  progress: string | null;
  undeliveredSteer: string | null;
};

export const INITIAL: HelmState = {
  threadId: null,
  conversation: 0,
  threadName: null,
  routeLabel: null,
  cwd: null,
  items: [],
  pos: {},
  runState: 'idle',
  activeTurnId: null,
  turnStartedAt: null,
  activeItemId: null,
  turnMeta: {},
  retrying: null,
  notice: null,
  usage: null,
  rateLimits: null,
  approvals: [],
  clarifies: [],
  promptsGone: {},
  hydrating: false,
  codexDown: null,
  readOnly: false,
  queued: [],
  terminal: null,
  submittedAt: null,
  acceptedAt: null,
  lastEventAt: null,
  runEventAt: null,
  stalled: null,
  stop: null,
  threadModel: null,
  progress: null,
  undeliveredSteer: null,
};

/** Clears everything a live run carries; spread over a state to settle it. */
const SETTLED = {
  runState: 'idle',
  activeTurnId: null,
  turnStartedAt: null,
  activeItemId: null,
  retrying: null,
  submittedAt: null,
  acceptedAt: null,
  stalled: null,
  stop: null,
  progress: null,
} as const satisfies Partial<HelmState>;

export type HelmAction =
  /** `now` defaults to the wall clock; tests pin it. */
  | { t: 'events'; events: StreamEvent[]; now?: number }
  | { t: 'hydrating'; threadId: string }
  | {
      t: 'hydrate';
      authoritative?: boolean;
      threadId: string;
      items: TItem[];
      cwd: string | null;
      name: string | null;
      readOnly?: boolean;
      routeLabel?: string | null;
      queued?: QueuedMessage[];
      terminal?: TerminalInfo | null;
      /** The helm's word on the run: undefined when its history cannot say. */
      running?: boolean;
      activeTurnId?: string | null;
      turnStartedAt?: number | null;
      model?: string | null;
      /** When the snapshot was requested — live transitions after it win. */
      requestedAt?: number;
      now?: number;
    }
  | { t: 'reset'; cwd: string | null }
  | { t: 'push'; item: TItem; now?: number }
  /** A send whose optimistic row waits for the helm (attachments). */
  | { t: 'submitting'; now?: number }
  /** Stop pressed: the line reads "Stopping…" until the turn settles. */
  | { t: 'stopping'; now?: number }
  /** The helm refused the Stop — the line offers the local way out. */
  | { t: 'stopFailed'; message: string; now?: number }
  /** Local reset of a turn the helm never confirmed ending. */
  | { t: 'markStopped' }
  | { t: 'clearUndeliveredSteer' }
  /** The helm answered the waiting send's `turn/start`, naming the turn it opened when it does. */
  | { t: 'turnAccepted'; turnId: string | null; now?: number }
  /**
   * Snapshot of the helm's pending prompts (boot, every reconnect). It is
   * authoritative for what this tab knew before `startedAt`; what streamed in
   * while it was in flight survives, and what resolved meanwhile stays gone.
   */
  | { t: 'prompts'; approvals?: Approval[]; clarifies?: Clarify[]; startedAt: number }
  /** A prompt answered here, or one the helm says is already gone. */
  | { t: 'promptGone'; kind: 'approval' | 'clarify'; id: number; now?: number }
  /** The open thread was re-pinned to another model in place. */
  | { t: 'threadModel'; threadId: string; model: string | null; routeLabel?: string | null }
  | { t: 'steerDelivery'; id: string; status: 'accepted' | 'failed' }
  /** A terminal-injected row the helm refused — the row reads failed and offers a retry. */
  | { t: 'terminalDelivery'; id: string; status: 'failed' }
  | { t: 'adopt'; threadId: string }
  | { t: 'approvals'; approvals: Approval[] }
  | { t: 'notice'; notice: Notice | null }
  | { t: 'cwd'; cwd: string | null }
  | { t: 'term/done'; id: string; exitCode: number; stdout: string; stderr: string }
  | { t: 'gen/update'; id: string; patch: Record<string, unknown> }
  /** Remove a failed user message and the rest of its failed turn — the step
   * before a retry echoes the same text again. A completed turn is left alone. */
  | { t: 'dropFailedTurn'; id: string }
  | { t: 'idle' };

function indexOf(items: TItem[]): Record<string, number> {
  const pos: Record<string, number> = {};
  for (let i = 0; i < items.length; i++) pos[items[i].id] = i;
  return pos;
}

/**
 * A message pasted into a terminal-owned session comes back twice: the helm's
 * immediate `terminal-<clientId>` echo (`terminalInjected`), then the tailed
 * transcript row seconds later — the latter without any client id. Identical
 * text inside this window is that same message, not a repeat.
 */
export const TERMINAL_ECHO_WINDOW_MS = 30_000;

/** How far back a text-keyed twin is looked for — a send is always near the tail. */
const TWIN_SCAN = 50;

// The path is absolute, or gone: the terminal drops it and a merged paste may follow the colon directly.
const ATTACHED_IMAGE_LINE = /Attached image(?: "[^"\n]*")?:[ \t]*(?:\[Image #\d+\]|\/\S*)?/g;
const IMAGE_CHIP = /\[Image #\d+\]/g;

/**
 * The words of a user message as a terminal keeps them: the helm's "Attached image …: /path" lines
 * (Claude Code turns the path into an "[Image #N]" chip) and the chips removed, whitespace runs
 * collapsed. The helm (`sessions.ts` `echoCore`) and the native store fold echoes by the same rule.
 */
export function echoCore(text: string): string {
  return text.replace(ATTACHED_IMAGE_LINE, ' ').replace(IMAGE_CHIP, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The corrections of the last strand (steers after its user message) whose words the undelivered
 * text names — the gateway may hand several queued ones back joined — read "not delivered" from
 * now on. Nothing is marked on a guess. Same rule as the native `ChatStore.markSteerUndelivered`.
 */
function markSteerUndelivered(state: HelmState, text: string): Partial<HelmState> {
  const wanted = echoCore(text);
  if (!wanted) return {};
  let strand = -1;
  for (let i = state.items.length - 1; i >= 0; i--) {
    if (state.items[i].type === 'userMessage' && !state.items[i].steered) { strand = i; break; }
  }
  let items: TItem[] | null = null;
  for (let i = strand + 1; i < state.items.length; i++) {
    const row = state.items[i];
    if (row.type !== 'userMessage' || !row.steered || row.steerDelivery === 'failed') continue;
    const words = echoCore(userWords(row));
    if (words && (words === wanted || wanted.includes(words))) (items ??= state.items.slice())[i] = { ...row, steerDelivery: 'undelivered' };
  }
  return items ? { items } : {};
}

/** A user row's text parts, one per line (the bare `text` of an echo that has none). */
function userWords(item: TItem): string {
  const it = item as any;
  const parts = Array.isArray(it.content) ? it.content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string') : [];
  return (parts.length ? parts.map((part: any) => part.text).join('\n') : String(it.text ?? '')).trim();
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
  return HAS_ATTACHED_PATH.test(a) && HAS_ATTACHED_PATH.test(b) ? a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim() : true;
}

/**
 * Whether two user rows are the same message for folding an echo: the same [echoCore], or — when
 * neither has words left (an attachment-only write) — [sameAttachments].
 */
function sameWords(a: TItem, b: TItem): boolean {
  const left = userWords(a);
  const right = userWords(b);
  const coreA = echoCore(left);
  const coreB = echoCore(right);
  return coreA || coreB ? coreA === coreB : sameAttachments(left, right);
}

type Absorbed = { ids: Set<string>; clients: Set<string> };

/** The writes a row took in (`absorbedIds`/`absorbedClientIds`: pastes the terminal merged into one prompt). */
function absorbedBy(item: TItem): Absorbed | null {
  if (item?.type !== 'userMessage') return null;
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '') : [];
  const ids = strings(item.absorbedIds);
  const clients = strings(item.absorbedClientIds);
  return ids.length || clients.length ? { ids: new Set(ids), clients: new Set(clients) } : null;
}

function isAbsorbed(row: TItem, absorbed: Absorbed): boolean {
  if (row.type !== 'userMessage') return false;
  if (absorbed.ids.has(row.id) || (typeof row.localId === 'string' && absorbed.ids.has(row.localId))) return true;
  const clientId = typeof row.clientId === 'string' ? row.clientId : row.id.startsWith('local-') ? row.id.slice('local-'.length) : null;
  return clientId !== null && absorbed.clients.has(clientId);
}

/** A row that took other writes in replaces them: their rows go. */
function dropAbsorbed(state: HelmState, item: TItem): HelmState {
  const absorbed = absorbedBy(item);
  if (!absorbed) return state;
  const items = state.items.filter((row) => row.id === item.id || !isAbsorbed(row, absorbed));
  return items.length === state.items.length ? state : { ...state, items, pos: indexOf(items) };
}

/**
 * Bring a wire user row into the shape the transcript renders. The terminal
 * echo carries a bare `text` (no `content` parts) and no clock; a row that
 * arrived with no `sentAt` starts its dedupe window now.
 */
function normalizeIncoming(item: TItem): TItem {
  if (!item || item.type !== 'userMessage') return item;
  let next = item;
  if (!Array.isArray(next.content) && typeof next.text === 'string') {
    next = { ...next, content: [{ type: 'text', text: next.text }] };
  }
  if (next.terminalInjected === true && typeof next.sentAt !== 'number') {
    next = { ...next, sentAt: Date.now() };
  }
  return next;
}

/** The twin's turn evidence — defaults the echo may refine, never lose. */
function turnDefaults(twin: TItem): Record<string, unknown> {
  return {
    ...(twin._turnId != null ? { _turnId: twin._turnId } : {}),
    ...(twin._turnStatus != null ? { _turnStatus: twin._turnStatus } : {}),
  };
}

/** What an optimistic terminal row owns outright; a sparse echo must not strip it. */
function terminalKeep(twin: TItem, item: TItem): Record<string, unknown> {
  if (twin.terminalInjected !== true) return {};
  return {
    terminalInjected: true,
    ...(twin.steered != null ? { steered: twin.steered } : {}),
    ...(twin.steerDelivery != null ? { steerDelivery: twin.steerDelivery } : {}),
    ...(twin.clientId != null ? { clientId: twin.clientId } : {}),
    // The dedupe window opened at the send, not at the echo.
    ...(typeof twin.sentAt === 'number' ? { sentAt: twin.sentAt } : {}),
    ...(!Array.isArray(item.content) && Array.isArray(twin.content) ? { content: twin.content } : {}),
  };
}

/** Newest terminal-injected user row with the same words ([sameWords]) inside the echo window. */
function recentTerminalTwin(items: TItem[], item: TItem, now: number): number | undefined {
  if (item.type !== 'userMessage' || !userWords(item)) return undefined;
  for (let i = items.length - 1, seen = 0; i >= 0 && seen < TWIN_SCAN; i--, seen++) {
    const row = items[i];
    if (row.type !== 'userMessage' || row.terminalInjected !== true) continue;
    if (typeof row.sentAt !== 'number' || now - row.sentAt > TERMINAL_ECHO_WINDOW_MS) continue;
    if (sameWords(row, item)) return i;
  }
  return undefined;
}

/**
 * Live terminal-injected rows that match no hydrated row by id or client id, each paired with the
 * newest free hydrated user row that says the same ([sameWords]) — newest write first, so repeated
 * identical writes keep their order. No time window: a snapshot holding the twin is the proof, and
 * a twin left unpaired is the stale echo that used to be appended after the reply.
 */
function terminalTwins(hydrated: TItem[], live: TItem[], byId: Record<string, number>, byClient: Map<string, number>): Map<number, number> {
  const strong = (item: TItem): number | undefined => byId[item.id]
    ?? (item.type === 'userMessage' && item.clientId ? byClient.get(String(item.clientId)) : undefined)
    ?? (item.type === 'userMessage' && item.id.startsWith('local-') ? byClient.get(item.id.slice('local-'.length)) : undefined);
  const taken = new Set<number>();
  for (const item of live) {
    const at = strong(item);
    if (at !== undefined) taken.add(at);
  }
  const twins = new Map<number, number>();
  for (let index = live.length - 1; index >= 0; index--) {
    const item = live[index];
    if (item.type !== 'userMessage' || item.terminalInjected !== true || strong(item) !== undefined) continue;
    for (let i = hydrated.length - 1; i >= 0; i--) {
      const row = hydrated[i];
      if (row.type !== 'userMessage' || taken.has(i) || !sameWords(item, row)) continue;
      twins.set(index, i);
      taken.add(i);
      break;
    }
  }
  return twins;
}

/**
 * Resume is an asynchronous snapshot. SSE can deliver new items while that
 * snapshot is in flight, so replacing the list would erase the live tail.
 * Hydrated history supplies the stable order; live rows win on overlapping ids
 * and live-only rows are appended in arrival order.
 */
function mergeHydratedItems(hydrated: TItem[], live: TItem[], terminalSnapshot = false,
  authoritative = false, activeTurnId: string | null = null, preserveNewer = false): TItem[] {
  // Writes the helm folded into one prompt (a terminal merged the pastes) are that prompt now.
  const absorbed = hydrated.map(absorbedBy).filter((value): value is Absorbed => value !== null);
  if (absorbed.length) {
    const gone = (row: TItem) => absorbed.some((set) => isAbsorbed(row, set));
    hydrated = hydrated.filter((row) => !gone(row));
    live = live.filter((row) => !gone(row));
  }
  const merged = hydrated.slice();
  const byId = indexOf(merged);
  const byClient = new Map<string, number>();
  merged.forEach((item, at) => {
    if (item.type === 'userMessage' && item.clientId) byClient.set(String(item.clientId), at);
  });
  // A terminal-injected row's transcript twin may carry neither its id nor its client id (an older
  // helm, a row it could not place) — the twin found by its words is that message.
  const twins = terminalTwins(hydrated, live, byId, byClient);
  // Hydrated user rows already claimed by a text-keyed live twin.
  const claimed = new Set<number>(twins.values());
  // This device's own rows (/img /tts /video results, `!` output): no history holds them, so a
  // re-read keeps each after the row it followed (`after`, an index into `merged`).
  const localRows: { item: TItem; after: number }[] = [];
  let lastAt = -1;

  for (const [index, item] of live.entries()) {
    let at: number | undefined = byId[item.id];
    let matchedByClient = false;
    if (at === undefined && item.type === 'userMessage' && item.clientId) {
      at = byClient.get(String(item.clientId));
    }
    if (at === undefined && item.type === 'userMessage' && item.id.startsWith('local-')) {
      const byLocal = byClient.get(item.id.slice('local-'.length));
      at = byLocal;
      matchedByClient = byLocal !== undefined;
    }
    if (at === undefined && twins.has(index)) {
      at = twins.get(index);
      matchedByClient = true;
    }
    if (at === undefined && authoritative) {
      const text = itemText(item);
      // Gateway history rekeys messages, but completed live rows still carry
      // useful timing and optimistic render identity. Fold them into one twin.
      for (let i = hydrated.length - 1; text && i >= 0; i--) {
        if (claimed.has(i) || hydrated[i].type !== item.type || itemText(hydrated[i]) !== text) continue;
        at = i;
        claimed.add(i);
        matchedByClient = true;
        break;
      }
    }
    if (at === undefined && isLocalOnly(item)) {
      localRows.push({ item, after: lastAt });
      continue;
    }
    if (at === undefined) {
      const pendingUser = item.type === 'userMessage' && item.id.startsWith('local-') && !item._turnId;
      if (authoritative && !preserveNewer && item._turnId !== activeTurnId && !pendingUser) continue;
      if (terminalSnapshot && !item.id.startsWith('local-') && item.terminalInjected !== true) continue;
      at = merged.length;
      merged.push(item);
    } else {
      // Keep the durable id when an optimistic local row matched a hydrated
      // echo by client id; the local row only contributes fresh fields.
      merged[at] = authoritative && item._turnId !== activeTurnId
        ? { ...item, ...merged[at], ...(item.type === 'userMessage' ? { localId: item.localId ?? item.id } : {}) }
        : terminalSnapshot && !matchedByClient
        ? { ...item, ...merged[at], ...terminalKeep(item, merged[at]) }
        : matchedByClient
        ? { ...merged[at], ...item, id: merged[at].id, localId: typeof item.localId === 'string' ? item.localId : item.id }
        : { ...merged[at], ...item };
    }
    byId[item.id] = at;
    lastAt = at;
    if (item.type === 'userMessage' && item.clientId) byClient.set(String(item.clientId), at);
  }
  // Highest anchor first, so an insertion never moves an anchor still to come.
  localRows.map((row, order) => ({ ...row, order }))
    .sort((a, b) => b.after - a.after || b.order - a.order)
    .forEach((row) => merged.splice(row.after + 1, 0, row.item));
  return merged;
}

/** Rows only this device has: `/img` `/tts` `/video` results and `!` shell output. */
function isLocalOnly(item: TItem): boolean {
  return item.type === 'tiller/gen' || item.type === 'tiller/term';
}

/**
 * Within one `reduce` call the reducer owns a single fresh copy of `items`:
 * the first write copies, every later write in the same call mutates that
 * copy. A batch of streamed deltas therefore costs one O(n) copy instead of
 * one per token, and no array that has left `reduce` is ever mutated.
 */
let ownedItems: TItem[] | null = null;
function itemsForWrite(state: HelmState): TItem[] {
  if (ownedItems && ownedItems === state.items) return ownedItems;
  ownedItems = state.items.slice();
  return ownedItems;
}

/**
 * Insert or replace an item in place. An echoed user message (matched by
 * `clientId`) replaces its optimistic twin instead of duplicating it — and
 * remembers the twin's id as `localId`, so the turn's render key holds.
 */
function upsert(state: HelmState, item: TItem): HelmState {
  state = dropAbsorbed(state, item);
  const pos = state.pos;
  let at = pos[item.id];

  if (at === undefined && item.type === 'userMessage' && item.clientId) {
    const localId = `local-${String(item.clientId)}`;
    const localAt = pos[localId];
    if (localAt !== undefined) {
      const items = itemsForWrite(state);
      const twin = items[localAt];
      // The twin may already be claimed by its turn (`turn/started` arrives
      // before the echo); the echo must not strip that delivery evidence.
      items[localAt] = {
        ...turnDefaults(twin),
        ...item,
        ...terminalKeep(twin, item),
        localId,
      };
      const nextPos = { ...pos };
      delete nextPos[localId];
      nextPos[item.id] = localAt;
      return { ...state, items, pos: nextPos };
    }
  }

  // An echo whose row a re-read already folded into its transcript twin (the
  // twin kept the client id) lands on that row instead of opening a second one.
  if (at === undefined && item.type === 'userMessage' && item.clientId) {
    const clientId = String(item.clientId);
    for (let i = state.items.length - 1, seen = 0; i >= 0 && seen < TWIN_SCAN; i--, seen++) {
      const row = state.items[i];
      if (row.type !== 'userMessage' || row.clientId == null || String(row.clientId) !== clientId) continue;
      const items = itemsForWrite(state);
      items[i] = { ...row, ...item, id: row.id };
      return { ...state, items, pos: { ...pos, [item.id]: i } };
    }
  }

  // Secondary key for terminal-owned sessions: the transcript's own copy of a
  // message pasted seconds ago (no client id on it) folds into the injected
  // row and hands it the durable id, so a later hydration matches by id.
  if (at === undefined && item.type === 'userMessage') {
    const twinAt = recentTerminalTwin(state.items, item, Date.now());
    if (twinAt !== undefined) {
      const items = itemsForWrite(state);
      const twin = items[twinAt];
      items[twinAt] = {
        ...turnDefaults(twin),
        ...item,
        ...terminalKeep(twin, item),
        localId: typeof twin.localId === 'string' ? twin.localId : twin.id,
      };
      const nextPos = { ...pos };
      delete nextPos[twin.id];
      nextPos[item.id] = twinAt;
      return { ...state, items, pos: nextPos };
    }
  }

  if (at === undefined) {
    const items = itemsForWrite(state);
    items.push(item);
    return { ...state, items, pos: { ...pos, [item.id]: items.length - 1 } };
  }

  const items = itemsForWrite(state);
  items[at] = { ...items[at], ...item };
  return { ...state, items };
}

/** Append streamed text onto a field of an in-flight item. */
function appendTo(state: HelmState, itemId: string, mutate: (draft: any) => void, seed?: Partial<TItem>): HelmState {
  if (!itemId) return state;
  if (state.pos[itemId] === undefined) {
    if (!seed?.type) return state;
    state = upsert(state, { id: itemId, type: seed.type, _turnId: state.activeTurnId, ...seed });
  }
  const at = state.pos[itemId];
  const items = itemsForWrite(state);
  const draft: any = { ...items[at] };
  mutate(draft);
  items[at] = draft;
  return { ...state, items };
}

/** The item of an item/* notification, stamped with its turn when named. */
function stamped(params: any): TItem {
  const item = normalizeIncoming(params?.item);
  return typeof params?.turnId === 'string' ? { ...item, _turnId: params.turnId } : item;
}

/** Stamp `turnId` on the newest user row (not a steer) that no turn owns yet,
    among the rows before `before`. A turn that already owns one (its
    `turn/start` reply beat the event) claims no second, older row. */
function claimTurn(state: HelmState, turnId: string, before = state.items.length): TItem[] {
  if (state.items.some(item => item.type === 'userMessage' && !item.steered && item._turnId === turnId)) return state.items;
  const at = state.items.findLastIndex(
    (item, index) => index < before && item.type === 'userMessage' && !item.steered && item._turnId == null,
  );
  if (at === -1) return state.items;
  const items = itemsForWrite(state);
  items[at] = { ...items[at], _turnId: turnId };
  return items;
}

function pushSys(state: HelmState, id: string, kind: string): HelmState {
  if (state.pos[id] !== undefined) return state;
  return upsert(state, { type: SYS_TYPE, id, kind });
}

/** Thread-scoped methods must match the open thread; the rest pass through. */
function relevant(state: HelmState, method: string, params: any): boolean {
  if (method.startsWith('tiller/') || method.startsWith('account/')) return true;
  const threadId = params?.threadId ?? params?.thread?.id;
  // A blank store has no selected thread; it is not a wildcard for events
  // emitted by every session still running on the helm.
  return !threadId || threadId === state.threadId;
}

/**
 * Evidence the open turn is alive: anything its engine emitted for this
 * thread. The helm's own stall report is the opposite of evidence, and a
 * blank store has no turn to be alive.
 */
function isTurnActivity(method: string, params: any, threadId: string | null): boolean {
  if (!threadId || method === 'tiller/turnStalled') return false;
  if ((params?.threadId ?? params?.thread?.id) !== threadId) return false;
  return method.startsWith('item/') || method.startsWith('turn/') || method === 'error'
    || method === 'thread/tokenUsage/updated' || method === 'tiller/approvalRequested'
    || method === 'tiller/clarifyRequested' || method === 'tiller/alternatives';
}

/** Resolved prompt ids remembered; a snapshot in flight is seconds old at most. */
const GONE_CAP = 64;

function promptKey(kind: 'approval' | 'clarify', id: number): string {
  return `${kind === 'approval' ? 'a' : 'c'}:${id}`;
}

function markGone(gone: Record<string, number>, key: string, now: number): Record<string, number> {
  const next = { ...gone, [key]: now };
  const keys = Object.keys(next);
  if (keys.length > GONE_CAP) {
    for (const key of keys.sort((a, b) => next[a] - next[b]).slice(0, keys.length - GONE_CAP)) delete next[key];
  }
  return next;
}

/**
 * A prompt snapshot over what this tab holds: the snapshot wins for anything
 * known before the fetch began (resolved while the phone slept — gone; parked
 * while it slept — shown), a prompt that streamed in during the fetch
 * survives it, and one resolved during the fetch stays resolved. Ids restart
 * when the helm does, hence a time test rather than an id blacklist.
 */
/**
 * A prompt announced under an id this client already holds: the list as it
 * stands when the content is the same, the helm's version in the card's place
 * when it differs (a restarted helm, or one whose engine respawned, can reuse
 * an id; a card must never answer a prompt it does not show), or null when
 * the id is new.
 */
function heldPrompt<T extends { id: number; seenAt?: number }>(list: T[], prompt: T, now: number): T[] | null {
  const at = list.findIndex((known) => known.id === prompt.id);
  if (at === -1) return null;
  const { seenAt: _seen, ...known } = list[at];
  const { seenAt: _new, ...fresh } = prompt;
  if (JSON.stringify(known) === JSON.stringify(fresh)) return list;
  const next = list.slice();
  next[at] = { ...prompt, seenAt: now };
  return next;
}

function mergePrompts<T extends { id: number; seenAt?: number }>(
  current: T[],
  snapshot: T[],
  startedAt: number,
  gone: Record<string, number>,
  kind: 'approval' | 'clarify',
): T[] {
  const ids = new Set(snapshot.map((prompt) => prompt.id));
  const kept = snapshot
    .filter((prompt) => !((gone[promptKey(kind, prompt.id)] ?? -Infinity) >= startedAt))
    .map((prompt) => {
      const seenAt = current.find((known) => known.id === prompt.id)?.seenAt;
      return seenAt === undefined ? prompt : { ...prompt, seenAt };
    });
  const fresh = current.filter((prompt) => !ids.has(prompt.id) && (prompt.seenAt ?? -Infinity) >= startedAt);
  return [...kept, ...fresh];
}

/** Engines that run under the codex app-server — the ones its exit takes down. */
function isCodexThread(threadId: unknown): boolean {
  return typeof threadId === 'string' && threadId !== '' && !/^(hermes|claude|terminal)-/.test(threadId);
}

function applyEvent(state: HelmState, event: StreamEvent, now: number): HelmState {
  const { method, params } = event;
  if (!relevant(state, method, params)) return state;
  const next = applyMethod(state, method, params, now);
  if (!isTurnActivity(method, params, state.threadId)) return next;
  // Within one batch every event shares a clock: bump once, not per delta.
  if (next.lastEventAt === now && next.stalled === null) return next;
  // Any sign of life from the engine ends a reported stall.
  return { ...next, lastEventAt: now, stalled: null };
}

function applyMethod(state: HelmState, method: string, params: any, now: number): HelmState {
  switch (method) {
    case 'thread/started': {
      // Adopt only when nothing is open — a foreign thread must not hijack us.
      if (state.threadId && params?.thread?.id !== state.threadId) return state;
      const thread = params?.thread ?? {};
      return {
        ...state,
        threadId: thread.id ?? state.threadId,
        cwd: thread.cwd ?? state.cwd,
        threadName: thread.name ?? state.threadName,
        codexDown: null,
      };
    }

    case 'thread/name/updated':
      return { ...state, threadName: params?.name ?? state.threadName };

    case 'turn/started': {
      const turnId = params?.turn?.id ?? null;
      return {
        ...state,
        runState: 'running',
        progress: null,
        activeTurnId: turnId,
        turnStartedAt: state.turnStartedAt ?? now,
        retrying: null,
        notice: null,
        codexDown: null,
        submittedAt: null,
        acceptedAt: null,
        stalled: null,
        runEventAt: now,
        // The message that opened this turn is the newest user row no turn has
        // claimed yet — an optimistic echo is born without a `_turnId`, and
        // some engines never echo it back stamped. Claiming it here is what
        // lets `turn/completed` mark the row sent, failed or done.
        items: turnId ? claimTurn(state, turnId) : state.items,
      };
    }

    case 'turn/completed': {
      const turn = params?.turn ?? {};
      // The end of a turn this tab already moved past (Stop, then a send) must
      // not settle the send that is waiting for its own turn to open: that
      // send's message sits after the old turn's rows. A `turn/started` this tab
      // missed (a stream gap) looks alike — no turn open, a send waiting — but
      // there the message waiting is this turn's own, before the rows it
      // produced: this is the end of the run on screen, and it settles. Reading
      // it as superseded left "Working…" up for good.
      const lastOwn = turn.id == null ? -1 : state.items.findLastIndex(item => item._turnId === turn.id);
      const waiting = turn.id != null && state.activeTurnId == null && state.submittedAt != null;
      const superseded = (waiting && lastOwn !== -1
        && state.items.some((item, at) => at > lastOwn && item.type === 'userMessage' && !item.steered && item._turnId !== turn.id))
        // Nor does the late end of another turn settle the one running now
        // (a stopped turn's completion landing after the next one opened).
        || (turn.id != null && state.activeTurnId != null && turn.id !== state.activeTurnId);
      // The message that missed `turn/started` never claimed is this turn's: its
      // bubble reads done (or failed), not "failed · retry" over its own reply.
      const claimed = waiting && !superseded && lastOwn !== -1
        ? claimTurn(state, turn.id, state.items.findIndex(item => item._turnId === turn.id))
        : state.items;
      let next: HelmState = {
        ...state,
        ...(superseded ? {} : { ...SETTLED, runEventAt: now }),
        // The reply's provenance footer — the server stamps model/provider.
        items: claimed.map(item => item._turnId === turn.id
          ? { ...item, _turnStatus: turn.status } : item),
        ...(turn.id
          ? {
              turnMeta: {
                ...state.turnMeta,
                [turn.id]: {
                  model: turn.model ?? state.turnMeta[turn.id]?.model ?? null,
                  provider: turn.provider ?? state.turnMeta[turn.id]?.provider ?? null,
                  elapsedMs: turnElapsedMs(turn.elapsedMs, state.turnStartedAt)
                    ?? state.turnMeta[turn.id]?.elapsedMs ?? null,
                },
              },
            }
          : {}),
      };
      if (turn.status === 'interrupted') {
        next = pushSys(next, `sys-${turn.id ?? 'turn'}`, 'interrupted');
      } else if (!superseded && turn.status === 'failed' && turn.error?.message) {
        // An earlier turn's failure is history; the notice belongs to the run on screen.
        next = {
          ...next,
          notice: { ...noticeFrom(turn.error.message, turn.error.codexErrorInfo), scope: 'turn', retry: { t: 'resend' } },
        };
      }
      return next;
    }

    case 'item/started':
      return {
        ...upsert(state, { ...normalizeIncoming(params.item), _turnId: params.turnId }),
        activeItemId: params.item?.id ?? state.activeItemId,
        retrying: null,
      };

    case 'item/updated':
      return upsert(state, stamped(params));

    case 'item/completed': {
      const next = upsert(state, stamped(params));
      const wasActive = state.activeItemId === params.item?.id;
      return { ...next, activeItemId: wasActive ? null : state.activeItemId, retrying: null };
    }

    case 'item/agentMessage/delta':
      return {
        ...appendTo(state, params.itemId, (draft) => {
          draft.text = (draft.text ?? '') + params.delta;
        }, { type: 'agentMessage', _turnId: params.turnId ?? state.activeTurnId }),
        activeItemId: params.itemId,
        retrying: null,
      };

    case 'item/plan/delta':
      return {
        ...appendTo(state, params.itemId, (draft) => {
          draft.text = (draft.text ?? '') + params.delta;
        }, { type: 'plan', _turnId: params.turnId ?? state.activeTurnId }),
        activeItemId: params.itemId,
      };

    case 'item/reasoning/textDelta':
    case 'item/reasoning/summaryTextDelta': {
      const key = method.endsWith('summaryTextDelta') ? 'summary' : 'content';
      const index = params.contentIndex ?? 0;
      return {
        ...appendTo(state, params.itemId, (draft) => {
          const parts: string[] = [...(draft[key] ?? [])];
          parts[index] = (parts[index] ?? '') + params.delta;
          draft[key] = parts;
        }, { type: 'reasoning', _turnId: params.turnId ?? state.activeTurnId }),
        activeItemId: params.itemId,
        retrying: null,
      };
    }

    case 'item/commandExecution/outputDelta':
      return {
        ...appendTo(state, params.itemId, (draft) => {
          draft.aggregatedOutput = (draft.aggregatedOutput ?? '') + params.delta;
          if (typeof params.activityAt === 'number') draft.updatedAtMs = params.activityAt;
        }, { type: 'commandExecution', _turnId: params.turnId ?? state.activeTurnId }),
        activeItemId: params.itemId,
        retrying: null,
      };

    case 'thread/tokenUsage/updated': {
      const total = params?.tokenUsage?.total ?? {};
      return {
        ...state,
        usage: {
          totalTokens: total.totalTokens,
          inputTokens: total.inputTokens,
          cachedInputTokens: total.cachedInputTokens,
          outputTokens: total.outputTokens,
          contextWindow: params?.tokenUsage?.modelContextWindow ?? null,
        },
      };
    }

    case 'account/rateLimits/updated': {
      const snapshot = params?.rateLimits ?? {};
      const window = snapshot.primary ?? snapshot.secondary ?? null;
      if (!window) return state;
      return {
        ...state,
        rateLimits: {
          usedPercent: window.usedPercent,
          windowMins: window.windowDurationMins ?? null,
          resetsAt: window.resetsAt ?? null,
          planType: snapshot.planType ?? null,
        },
      };
    }

    case 'error': {
      if (params?.willRetry) {
        return { ...state, retrying: params?.error?.message ?? 'Stream dropped — retrying' };
      }
      return {
        ...state,
        ...SETTLED,
        runEventAt: now,
        notice: {
          ...noticeFrom(
            params?.error?.message ?? 'Codex reported an error.',
            params?.error?.codexErrorInfo,
          ),
          scope: 'turn',
          retry: { t: 'resend' },
        },
      };
    }

    // Streamed output of a threadless `!` shell command (command/exec).
    case 'command/exec/outputDelta': {
      const id = `term-${params?.processId}`;
      if (state.pos[id] === undefined) return state;
      let text = '';
      try {
        const bytes = Uint8Array.from(atob(params.deltaBase64 ?? ''), (c) => c.charCodeAt(0));
        text = new TextDecoder().decode(bytes);
      } catch {
        return state;
      }
      return appendTo(state, id, (draft) => {
        draft.output = (draft.output ?? '') + text;
      });
    }

    case 'tiller/approvalRequested': {
      const approval = params as Approval;
      if (!approval || typeof approval.id !== 'number') return state;
      const held = heldPrompt(state.approvals, approval, now);
      if (held) return held === state.approvals ? state : { ...state, approvals: held };
      return { ...state, approvals: [...state.approvals, { ...approval, seenAt: now }] };
    }

    case 'tiller/approvalResolved':
      return {
        ...state,
        approvals: state.approvals.filter((a) => a.id !== params?.id),
        promptsGone: markGone(state.promptsGone, promptKey('approval', params?.id), now),
      };

    case 'tiller/clarifyRequested': {
      const clarify = parseClarify(params);
      if (!clarify) return state;
      const held = heldPrompt(state.clarifies, clarify, now);
      if (held) return held === state.clarifies ? state : { ...state, clarifies: held };
      return { ...state, clarifies: [...state.clarifies, { ...clarify, seenAt: now }] };
    }

    case 'tiller/clarifyResolved':
      return {
        ...state,
        clarifies: state.clarifies.filter((c) => c.id !== params?.id),
        promptsGone: markGone(state.promptsGone, promptKey('clarify', params?.id), now),
      };

    // The helm heard nothing from the model for a long while. Proof the turn
    // is running too: a thread opened mid-turn (whose history could not say
    // so) adopts it, so Stop is there when it is needed most.
    case 'tiller/turnStalled': {
      if (!state.threadId || params?.threadId !== state.threadId) return state;
      const turnId = typeof params?.turnId === 'string' ? params.turnId : null;
      if (turnId && state.activeTurnId && turnId !== state.activeTurnId) return state;
      const silent = Number(params?.silentForMs);
      return {
        ...state,
        runState: 'running',
        activeTurnId: state.activeTurnId ?? turnId,
        stalled: {
          turnId, silentForMs: Number.isFinite(silent) && silent > 0 ? silent : 0, at: now,
          ...(typeof params?.alive === 'boolean' ? { alive: params.alive } : {}),
        },
      };
    }

    // A watched claude session's terminal let go (or grabbed it back).
    case 'tiller/turnProgress':
      if (params?.threadId !== state.threadId) return state;
      return { ...state, progress: typeof params?.message === 'string' ? params.message : null };
    case 'tiller/steerUndelivered': {
      if (params?.threadId !== state.threadId) return state;
      const text = typeof params?.text === 'string' ? params.text : null;
      return { ...state, undeliveredSteer: text, ...(text ? markSteerUndelivered(state, text) : {}) };
    }
    case 'tiller/claudeLive': {
      if (params?.threadId !== state.threadId) return state;
      return {
        ...state,
        readOnly: params?.live === true,
        ...(typeof params?.busy === 'boolean' ? { runState: params.busy ? 'running' as const : 'idle' as const } : {}),
        terminal: params?.live === true ? (params?.terminal ?? state.terminal) : null,
      };
    }

    case 'tiller/claudeQueue':
      if (params?.threadId !== state.threadId) return state;
      return { ...state, queued: Array.isArray(params?.queued) ? params.queued : [] };

    // Upstream refused the turn (balance, key, rate, 5xx) and the server has
    // already pinged other proxy models: offer the ones that answered on the
    // failure notice the turn just raised, or raise one if it did not.
    case 'tiller/alternatives': {
      if (params?.threadId !== state.threadId) return state;
      const alternatives: ModelAlternative[] = Array.isArray(params?.alternatives)
        ? params.alternatives.filter(
            (alt: unknown): alt is ModelAlternative =>
              !!alt && typeof alt === 'object'
              && typeof (alt as ModelAlternative).model === 'string'
              && typeof (alt as ModelAlternative).label === 'string',
          )
        : [];
      const offer = {
        alternatives,
        ...(typeof params?.turnId === 'string' ? { retryTurnId: params.turnId } : {}),
      };
      const failure = state.notice
        && ['error', 'auth', 'rate-limit', 'overloaded'].includes(state.notice.kind);
      const base: Notice = failure && state.notice
        ? state.notice
        : noticeFrom(typeof params?.message === 'string' && params.message ? params.message : 'Turn failed', undefined);
      return { ...state, notice: { ...base, ...offer } };
    }

    // Only the threads that ran on that process are reset. A helm that names
    // them is exact; an older one did not, and only codex threads ride the
    // app-server — a Hermes or Claude turn must not lose its Stop button or
    // its parked approvals because an unrelated process died.
    case 'tiller/codex/exited': {
      const named: string[] | null = Array.isArray(params?.threadIds)
        ? params.threadIds.filter((id: unknown): id is string => typeof id === 'string')
        : null;
      const affected = (threadId: unknown) => named ? typeof threadId === 'string' && named.includes(threadId) : isCodexThread(threadId);
      const approvals = state.approvals.filter((a) => !affected(a.params?.threadId));
      if (!affected(state.threadId)) {
        return approvals.length === state.approvals.length ? state : { ...state, approvals };
      }
      return {
        ...state,
        ...SETTLED,
        runEventAt: now,
        approvals,
        codexDown: { code: params?.code ?? null },
      };
    }

    default:
      return state;
  }
}

export function reduce(state: HelmState, action: HelmAction): HelmState {
  // Never reuse a copy across calls: the previous result has already escaped.
  ownedItems = null;
  switch (action.t) {
    case 'clearUndeliveredSteer': return { ...state, undeliveredSteer: null };
    case 'events': {
      const now = action.now ?? Date.now();
      let next = state;
      for (const event of action.events) next = applyEvent(next, event, now);
      ownedItems = null;
      return next;
    }

    case 'hydrating':
      return {
        ...INITIAL,
        conversation: state.conversation + 1,
        threadId: action.threadId,
        approvals: state.approvals,
        clarifies: state.clarifies,
        promptsGone: state.promptsGone,
        rateLimits: state.rateLimits,
        cwd: state.cwd,
        hydrating: true,
      };

    case 'hydrate': {
      if (state.threadId !== action.threadId) return state; // user moved on
      const verdict = { ...state, ...runVerdict(state, action) };
      const items = mergeHydratedItems(action.items, state.items, action.threadId.startsWith('terminal-'),
        action.authoritative === true, verdict.activeTurnId,
        action.requestedAt !== undefined && state.runEventAt !== null && state.runEventAt > action.requestedAt);
      return {
        ...state,
        items,
        pos: indexOf(items),
        cwd: action.cwd ?? state.cwd,
        threadName: action.name,
        routeLabel: action.routeLabel ?? null,
        hydrating: false,
        readOnly: action.readOnly === true,
        queued: action.queued ?? [],
        terminal: action.terminal ?? null,
        threadModel: action.model ?? state.threadModel,
        ...runVerdict(state, action),
      };
    }

    case 'reset':
      return {
        ...INITIAL,
        conversation: state.conversation + 1,
        approvals: state.approvals,
        clarifies: state.clarifies,
        promptsGone: state.promptsGone,
        rateLimits: state.rateLimits,
        cwd: action.cwd,
      };

    case 'push': {
      const next = upsert(state, action.item);
      // Only a user message opens a turn; local rows (e.g. `!` shell
      // commands) must not flip the run state — nor does text pasted into a
      // terminal-owned session, whose turn belongs to that other process.
      if (action.item.type !== 'userMessage' || action.item.terminalInjected === true) return next;
      const now = action.now ?? Date.now();
      return {
        ...next,
        runState: 'running',
        turnStartedAt: state.turnStartedAt ?? now,
        notice: null,
        // A steer joins the running turn; only a new message waits for one.
        ...(action.item.steered ? {} : { submittedAt: now, acceptedAt: null, stalled: null, stop: null }),
      };
    }

    case 'submitting':
      return { ...state, submittedAt: action.now ?? Date.now(), acceptedAt: null, notice: null, stalled: null, stop: null };

    // The helm took the waiting send. Its reply names the turn when the engine
    // does (Codex, Claude): a `turn/started` this tab never saw (a stream gap)
    // used to leave the run on "Sending…" with nothing for Stop, steer or Retry
    // to address. A turn already known here, or already ended here (its end
    // beat this reply), is left alone.
    case 'turnAccepted': {
      if (state.submittedAt == null || state.activeTurnId != null) return state;
      const now = action.now ?? Date.now();
      const turnId = action.turnId;
      if (!turnId) return { ...state, acceptedAt: now };
      if (state.turnMeta[turnId] || state.items.some(item => item._turnId === turnId && item._turnStatus != null && item._turnStatus !== 'inProgress')) return state;
      return {
        ...state,
        runState: 'running',
        activeTurnId: turnId,
        turnStartedAt: state.turnStartedAt ?? now,
        submittedAt: null,
        acceptedAt: null,
        runEventAt: now,
        items: claimTurn(state, turnId),
      };
    }

    case 'stopping':
      return { ...state, stop: { at: action.now ?? Date.now(), error: null } };

    case 'stopFailed':
      return { ...state, stop: { at: state.stop?.at ?? action.now ?? Date.now(), error: action.message } };

    // The person's call: the helm never confirmed the end, but nothing on
    // screen may keep pretending a turn runs. A history read requested before
    // this moment cannot put it back.
    case 'markStopped':
      return { ...state, ...SETTLED, runEventAt: Date.now() };

    case 'prompts':
      return {
        ...state,
        approvals: action.approvals
          ? mergePrompts(state.approvals, action.approvals, action.startedAt, state.promptsGone, 'approval')
          : state.approvals,
        clarifies: action.clarifies
          ? mergePrompts(state.clarifies, action.clarifies, action.startedAt, state.promptsGone, 'clarify')
          : state.clarifies,
      };

    case 'promptGone': {
      const now = action.now ?? Date.now();
      return {
        ...state,
        ...(action.kind === 'approval'
          ? { approvals: state.approvals.filter((a) => a.id !== action.id) }
          : { clarifies: state.clarifies.filter((c) => c.id !== action.id) }),
        promptsGone: markGone(state.promptsGone, promptKey(action.kind, action.id), now),
      };
    }

    // A re-pinned conversation names its new route at once (the header reads routeLabel first).
    case 'threadModel':
      return state.threadId === action.threadId
        ? { ...state, threadModel: action.model, ...(action.routeLabel !== undefined ? { routeLabel: action.routeLabel } : {}) }
        : state;
    // Delivery marks address the optimistic row by its local id; the echo may
    // already have swapped it in (`localId` remembers), so both ids match.
    case 'steerDelivery':
      return { ...state, items: state.items.map(item => item.id === action.id || item.localId === action.id ? { ...item, steerDelivery: action.status } : item) };

    case 'terminalDelivery':
      return { ...state, items: state.items.map(item => item.id === action.id || item.localId === action.id ? { ...item, terminalDelivery: action.status } : item) };

    case 'adopt':
      return { ...state, threadId: action.threadId };

    case 'approvals': {
      const known = new Set(state.approvals.map((a) => a.id));
      const merged = [...state.approvals, ...action.approvals.filter((a) => !known.has(a.id))];
      return { ...state, approvals: merged };
    }

    case 'notice':
      return { ...state, notice: action.notice };

    case 'cwd':
      return { ...state, cwd: action.cwd };

    case 'term/done': {
      const at = state.pos[action.id];
      if (at === undefined) return state;
      const items = state.items.slice();
      const draft: any = { ...items[at] };
      draft.exitCode = action.exitCode;
      // Buffered output only arrives when streaming was refused.
      if (!draft.output && (action.stdout || action.stderr)) {
        draft.output = [action.stdout, action.stderr].filter(Boolean).join('\n');
      }
      items[at] = draft;
      return { ...state, items };
    }

    case 'gen/update': {
      const at = state.pos[action.id];
      if (at === undefined) return state;
      const items = state.items.slice();
      items[at] = { ...items[at], ...action.patch };
      return { ...state, items };
    }

    case 'dropFailedTurn': {
      const at = state.pos[action.id];
      const user = at === undefined ? undefined : state.items[at];
      // Only a failed delivery is replaceable; a completed answer stays.
      if (!user || deliveryStage(user, state) !== 'failed') return state;
      const turnId = user._turnId;
      const items = state.items.filter(item => !(
        item.id === action.id
        || (turnId != null && item._turnId === turnId && item._turnStatus === 'failed')
      ));
      return { ...state, items, pos: indexOf(items) };
    }

    case 'idle':
      return { ...state, runState: 'idle', turnStartedAt: null, activeItemId: null, submittedAt: null, stalled: null, stop: null };

    default:
      return state;
  }
}

/**
 * What a history snapshot says about the run, applied unless the live stream
 * has already moved past it. Opening a thread mid-turn used to read idle — no
 * Stop, "outcome unavailable", and Send started a colliding turn; a phone that
 * slept through the end of a turn stayed "running" for good. The helm's word
 * fixes both, but only for what it can know: a live transition after the
 * snapshot was requested is newer, a send still waiting for its turn is
 * newer, and a terminal-owned session's run belongs to that other process.
 */
function runVerdict(state: HelmState, action: Extract<HelmAction, { t: 'hydrate' }>): Partial<HelmState> {
  if (action.readOnly === true || action.running === undefined) return {};
  const now = action.now ?? Date.now();
  if (state.runEventAt != null && state.runEventAt >= (action.requestedAt ?? now)) return {};
  if (action.running) {
    return {
      runState: 'running',
      activeTurnId: action.activeTurnId ?? state.activeTurnId,
      turnStartedAt: state.turnStartedAt ?? action.turnStartedAt ?? now,
      // Silence is measured from when this tab started watching.
      lastEventAt: state.lastEventAt ?? now,
    };
  }
  // A send still waiting for the helm is newer than any snapshot — unless the
  // helm already took it and this snapshot was asked for after that: then
  // nothing running means its turn already came and went (its `turn/started`
  // and `turn/completed` both fell into a gap) and "Sending…" must not stay.
  if (state.submittedAt != null && state.activeTurnId == null
    && (state.acceptedAt == null || (action.requestedAt ?? now) <= state.acceptedAt)) return {};
  if (state.runState === 'idle' && state.stop == null) return {};
  return { ...SETTLED };
}
