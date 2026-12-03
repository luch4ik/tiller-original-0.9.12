/**
 * The one hook wiring the wire to the screen: SSE → rAF-batched reducer,
 * plus every action the UI can take (send, steer, interrupt, decide, open).
 *
 * Delta notifications arrive in bursts far faster than a phone can paint;
 * queueing them and folding once per animation frame keeps streaming smooth
 * on a 60Hz handset instead of thrashing markdown re-renders per chunk.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  NO_CAPABILITIES,
  loadCachedCapabilities,
  parseCapabilities,
  saveCachedCapabilities,
  type Capabilities,
} from './capabilities';
import {publishHomeReports, type HomeFeed} from './homeDevices';
import {
  answerClarify as postClarifyAnswer,
  genImage,
  genSpeech,
  genVideo,
  cancelQueued,
  invalidateModelCatalog,
  isConnectionError,
  isGoneError,
  isNothingToStop,
  listClaudeSessions,
  listHermesThreads,
  listThreads,
  modelCatalog,
  parseClaudeSessions,
  pendingApprovalList,
  pendingClarifyList,
  pollVideoTask,
  queueTurn,
  resumeThread,
  rpc,
  sendDecision,
  sendToTerminal,
  setHermesDefault,
  steerTerminal,
  subscribe,
  type ClaudeSession,
} from './client';
import {
  DEFAULT_MODE,
  decisionFor,
  modeById,
  type Approval,
  type Clarify,
  type ModeId,
  type ModelAlternative,
  type ModelChoice,
  type Notice,
  type NoticeRetry,
  type NoticeScope,
  type StreamEvent,
  type TItem,
  type ThreadSummary,
  type Verdict,
  mergeThreadPages,
  olderAfterRefresh,
  withHeldLaptopPrompts,
} from './protocol';
import { INITIAL, reduce, type HelmState } from './store';
import { deliveryStage, failedUserRow, retryTextFor } from './turns';
import { itemText } from './itemText';
import { getShowLaptopSessions, useShowLaptopSessions } from './preferences';
import { isEngineRoute, loadRecentModels, pushRecentModel, routeAvailability, sameRoute } from './modelRecents';
import { STOP_CONFIRM_MS } from './turnPhase';

export function terminalChangeMarker(status: Record<string, unknown>): string | null {
  if (typeof status.rolloutVersion === 'string') return status.rolloutVersion;
  const values = [status.rolloutMtime, status.rolloutSize].filter(value => typeof value === 'number' && Number.isFinite(value));
  return values.length ? values.join(':') : null;
}

const KEYS = {
  model: 'tiller.model',
  /** Set once the human has picked any model (incl. "default") — the
      operator's suggested model only applies before that. */
  /* Bumping this suffix re-runs the one-time adoption of the helm's suggested
     default on browsers that already carry an older manual pick — how an
     owner-level routing change (hermes becoming the default gateway) reaches
     tabs that have been driven through the picker for weeks. */
  modelChosen: 'tiller.modelChosen2',
  mode: 'tiller.mode',
  effort: 'tiller.effort',
  cwd: 'tiller.cwd',
  thread: 'tiller.threadId',
  recentDirs: 'tiller.recentDirs',
} as const;

export type Effort = 'low' | 'medium' | 'high' | 'xhigh';

export type Attachment = { path: string; name: string; isImage: boolean };
export function attachmentInput(file: Attachment) {
  if (file.isImage) return { type: 'localImage', path: file.path };
  const name = file.name.replace(/[\[\]\r\n\\]/g, '_');
  const target = file.path.replace(/</g, '%3C').replace(/>/g, '%3E').replace(/\n/g, '%0A').replace(/\r/g, '%0D');
  return { type: 'text', text: 'Attached file: [' + name + '](' + target + ')\nThis is a host-file reference; use available file tools to inspect it. Native model support for this file type is not implied.', text_elements: [] };
}

/** Build one unambiguous thread route. Engine rows never masquerade as proxy models. */
export function threadStartParams(
  choice: ModelChoice | null,
  modeId: ModeId,
  cwd: string | null,
): Record<string, unknown> {
  if (choice?.provider === 'hermes') return { engine: 'hermes', ...(choice.id !== 'hermes-agent' ? { model: choice.id } : {}) };
  if (choice?.provider === 'claude') {
    return {
      engine: 'claude',
      engineMode: modeId,
      ...(cwd ? { cwd } : {}),
    };
  }
  const mode = modeById(modeId);
  return {
    ...(choice ? { model: choice.id } : {}),
    ...(choice?.provider ? { modelProvider: choice.provider } : {}),
    ...(cwd ? { cwd } : {}),
    approvalPolicy: mode.approvalPolicy,
    sandbox: mode.sandbox,
  };
}

function routeIdentity(choice: ModelChoice | null): string {
  if (choice === null || choice.provider === 'hermes') return 'hermes';
  if (choice.provider === 'claude') return 'claude';
  return `codex:${choice.provider ?? 'native'}`;
}

/** Engine and Codex provider routes are fixed at thread/start, so changing either opens a new chat. */
export function routeNeedsFreshThread(
  threadId: string | null,
  currentChoice: ModelChoice | null,
  nextChoice: ModelChoice | null,
): boolean {
  if (!threadId) return false;
  const openEngine = threadId.startsWith('hermes-')
    ? 'hermes'
    : threadId.startsWith('claude-')
      ? 'claude'
      : 'codex';
  const nextRoute = routeIdentity(nextChoice);
  if (openEngine !== nextRoute.split(':', 1)[0]) return true;
  if (openEngine === 'hermes') return (currentChoice?.id ?? 'hermes-agent') !== (nextChoice?.id ?? 'hermes-agent');
  return openEngine === 'codex' && routeIdentity(currentChoice) !== nextRoute;
}

/**
 * A Hermes thread can be re-pinned to another Hermes model in place
 * (`thread/model/set`) on a helm that supports it; every other route change
 * still needs a fresh thread.
 */
export function canRepinThread(threadId: string | null, nextChoice: ModelChoice | null): boolean {
  return !!threadId?.startsWith('hermes-') && (nextChoice === null || nextChoice.provider === 'hermes');
}

/** The photos a sent message carried (helm upload paths), as attachments a resend carries again. */
export function rowPhotos(item: TItem): Attachment[] {
  const content: unknown = (item as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: any): Attachment[] => part?.type === 'localImage' && typeof part.path === 'string' && part.path
    ? [{ path: part.path, name: part.path.split('/').pop() || 'photo.jpg', isImage: true }]
    : []);
}

/** Unsent drafts kept per conversation; the oldest goes first past this. */
export const THREAD_DRAFT_CAP = 32;

/**
 * The composer text for the conversation being opened, keeping what was typed
 * in the one being left: a draft belongs to its conversation, so leaving one
 * neither wipes it nor carries it into another chat. `''` keys the fresh chat.
 * Mutates `drafts`; the Compose client keeps the same rules (ThreadDrafts).
 */
export function switchThreadDraft(drafts: Map<string, string>, from: string | null, to: string | null, text: string): string {
  const leaving = from ?? '';
  drafts.delete(leaving);
  if (text.trim()) {
    drafts.set(leaving, text);
    while (drafts.size > THREAD_DRAFT_CAP) drafts.delete(drafts.keys().next().value as string);
  }
  const entering = to ?? '';
  const restored = drafts.get(entering) ?? '';
  drafts.delete(entering);
  return restored;
}

/** The server keeps 500 events for replay; a wider gap after a reconnect (or
    no cursor at all — nothing to replay against) means the thread must be
    re-read to show whatever ran while the tab slept. A server that came back
    with a lower seq restarted and forgot the backlog altogether. */
export const REPLAY_BACKLOG = 500;
export function needsResync(prevSeq: number, readySeq: number, isReconnect: boolean): boolean {
  if (!isReconnect) return false;
  return prevSeq === 0 || readySeq < prevSeq || readySeq - prevSeq > REPLAY_BACKLOG;
}

/** Whether the helm's suggested route replaces this device's selection: a
    fresh device (no pick yet) or one already riding the default follows the
    helm; an explicit manual pick is never overridden — not at startup, not
    when a completed retry promotes a new default mid-session. */
export function shouldAdopt(hasManualPick: boolean, followSuggested: boolean): boolean {
  return followSuggested || !hasManualPick;
}

/** An older helm answering a method it has never heard of — the cue to run
    the client-side sequence instead. A real failure of a known method (tmux
    gone, handoff in progress) is not one, so it never triggers a second paste. */
export function isUnsupportedMethod(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /does not support|not supported|unsupported|method not found|unknown method|unrecognized method|-32601/i.test(message);
}

/**
 * Whether this tab saw the turn that carried a user row complete — its answer
 * is on screen, so a Retry would ask the question twice. `turnMeta` is written
 * by `turn/completed` alone: a history snapshot's statuses cannot tell (a
 * Claude resume files the running turn under "completed" too). An unclaimed
 * row (its `turn/started` never arrived) was answered by the turn owning the
 * rows after it, up to the next message.
 */
export function answeredHere(state: Pick<HelmState, 'items' | 'turnMeta'>, rowId: string): boolean {
  const at = state.items.findIndex((item) => item.id === rowId || item.localId === rowId);
  if (at === -1) return false;
  const completed = (turnId: unknown) => typeof turnId === 'string' && state.turnMeta[turnId] !== undefined
    && state.items.some((item) => item._turnId === turnId && item._turnStatus === 'completed');
  const row = state.items[at];
  if (row._turnId != null) return completed(row._turnId);
  for (let i = at + 1; i < state.items.length; i++) {
    const item = state.items[i];
    if (item.type === 'userMessage' && !item.steered) break;
    if (completed(item._turnId)) return true;
  }
  return false;
}

/**
 * The turn a follow-up can join: the open one, or — while the send is still
 * "Sending…" — the one it opens within `limitMs`. Null once the run settled,
 * the conversation changed (`read` answers null) or no turn opened in time.
 */
export function waitForTurn(
  read: () => Pick<HelmState, 'threadId' | 'activeTurnId' | 'runState' | 'submittedAt'> | null,
  threadId: string,
  limitMs = STEER_WAIT_MS,
  everyMs = 100,
): Promise<string | null> {
  const started = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const now = read();
      if (!now || now.threadId !== threadId) return resolve(null);
      if (now.activeTurnId) return resolve(now.activeTurnId);
      if (now.runState === 'idle' && now.submittedAt == null) return resolve(null);
      if (Date.now() - started >= limitMs) return resolve(null);
      setTimeout(check, everyMs);
    };
    check();
  });
}

/** The words of a failure, never empty. */
export function errorText(err: unknown, fallback = 'Something went wrong.'): string {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return message.trim() || fallback;
}

/** "Can't reach your helm" for a dead link; the helm's own words otherwise. */
function actionMessage(err: unknown): string {
  return isConnectionError(err) ? "Can't reach your helm right now. Check your connection and retry." : errorText(err);
}

/** A failure the transcript shows with its own headline and, when it can, a Retry. */
export function problem(err: unknown, scope: NoticeScope, title: string, retry?: NoticeRetry): Notice {
  return { kind: 'error', scope, title, message: actionMessage(err), ...(retry ? { retry } : {}) };
}

function newClientId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random()}`;
}

/** The optimistic row for text pasted into a terminal-owned session. The
    helm's echo (`terminal-<clientId>`, or the tailed transcript within
    `TERMINAL_ECHO_WINDOW_MS`) swaps it in by client id or identical text. */
export function terminalUserRow(clientId: string, text: string, now = Date.now()) {
  return {
    type: 'userMessage' as const,
    id: `local-${clientId}`,
    clientId,
    content: [{ type: 'text', text }],
    terminalInjected: true,
    sentAt: now,
  };
}

function load<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      // Values written before the rewrite (and by the shot harness) are raw
      // strings — accept them rather than dropping the device's state.
      return raw as unknown as T;
    }
  } catch {
    return null;
  }
}

function save(key: string, value: unknown): void {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode */
  }
}

export type ConnState = 'connecting' | 'online' | 'reconnecting' | 'offline';

/**
 * A dropped socket that comes back within this window was a blip, not news:
 * "Reconnecting…" flashing on every network handoff taught people to ignore it.
 */
export const CONN_GRACE_MS = 2_000;
/** rAF never fires in a background tab; this timer still does (throttled). */
const FLUSH_FALLBACK_MS = 250;
/** After a Stop the helm accepted, ask it what runs if no ending arrives by then. */
const STOP_CHECK_MS = 3_000;
/** How long a follow-up typed during "Sending…" waits for its turn to open (the Compose client waits as long). */
export const STEER_WAIT_MS = 8_000;

/** One parked question's answer in flight, or the reason it failed. */
export type ClarifyStatus = { busy: boolean; error: string | null; answer: string | null };
/** Why a decision did not land, and which one to retry. */
export type DecisionError = { message: string; verdict: Verdict };

export function useHelm(enabled: boolean, onAuthLost?: () => void) {
  // The last grant this helm gave stands in while it is asked again: one
  // failed request must not drop the owner to the guest UI for the session.
  const [capabilities, setCapabilities] = useState<Capabilities>(() => loadCachedCapabilities() ?? NO_CAPABILITIES);
  const [capabilitiesEpoch, setCapabilitiesEpoch] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let delay = 1_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      void fetch('/api/capabilities', {credentials:'same-origin'})
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`Capabilities unavailable (${r.status})`)))
        .then(value => {
          if (!live) return;
          const parsed = parseCapabilities(value);
          setCapabilities(parsed);
          saveCachedCapabilities(parsed);
        })
        .catch(() => {
          if (!live) return;
          timer = setTimeout(ask, delay);
          delay = Math.min(delay * 2, 30_000);
        });
    };
    ask();
    return () => { live = false; clearTimeout(timer); };
  }, [enabled, capabilitiesEpoch]);
  const [state, dispatch] = useReducer(reduce, INITIAL);
  const [conn, setConn] = useState<ConnState>('connecting');
  /** Connection trouble that is not the event stream's (a laptop transcript
      that stopped refreshing). The connection strip shows it; the transcript
      never does. */
  const [linkIssue, setLinkIssue] = useState<string | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadsLoaded, setThreadsLoaded] = useState(false);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const threadsRequest = useRef(false);
  /** Where older Hermes conversations continue ("load older"); null when none are left. */
  const [hermesCursor, setHermesCursor] = useState<string | null>(null);
  const hermesCursorRef = useRef<string | null>(null);
  hermesCursorRef.current = hermesCursor;
  /** Hermes rows paged in past the first page, newest first. */
  const [olderThreads, setOlderThreads] = useState<ThreadSummary[]>([]);
  const [olderLoading, setOlderLoading] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const olderRequest = useRef(false);
  /** The first page last read, and whether the owner has paged past it (the cursor is then ours). */
  const firstPageRef = useRef<ThreadSummary[]>([]);
  const pagedRef = useRef(false);
  /** Host-machine Claude sessions (the drawer's "live on your laptop" rows).
      A newer helm pushes the inventory (`tiller/sessions`) whenever the
      registry or tmux changes; the GET remains for older helms and for
      explicit refreshes. */
  const [sessions, setSessions] = useState<ClaudeSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  /** Wall-clock of the last push on the current stream connection; 0 once the
      stream drops or the laptop-sessions preference turns off, so the next
      `ifStale` refresh really fetches. */
  const sessionsPushedAt = useRef(0);
  const [model, setModelState] = useState<ModelChoice | null>(() => load(KEYS.model));
  const [modeId, setModeState] = useState<ModeId>(() => load<ModeId>(KEYS.mode) ?? DEFAULT_MODE);
  const [effort, setEffortState] = useState<Effort>(() => load<Effort>(KEYS.effort) ?? 'medium');
  const [workdir, setWorkdirState] = useState<string | null>(() => load(KEYS.cwd));
  /** Routes picked on this device, newest first — for the picker's "recent" row. */
  const [recentModels, setRecentModels] = useState<ModelChoice[]>(() => loadRecentModels());
  /** The saved route checked against the helm's catalogue: a route that has
      left it must not keep reading "Selected" while every send fails. */
  const [routeStatus, setRouteStatus] = useState<'ok' | 'unavailable' | 'unknown'>('unknown');
  /** A route change that would leave this conversation, awaiting a yes. */
  const [routeChange, setRouteChange] = useState<{ choice: ModelChoice | null } | null>(null);

  // Refs so callbacks never go stale mid-turn.
  const stateRef = useRef(state);
  stateRef.current = state;
  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;
  const modelRef = useRef(model);
  modelRef.current = model;
  const modeRef = useRef(modeId);
  modeRef.current = modeId;
  const effortRef = useRef(effort);
  effortRef.current = effort;
  const workdirRef = useRef(workdir);
  workdirRef.current = workdir;
  const onAuthLostRef = useRef(onAuthLost);
  onAuthLostRef.current = onAuthLost;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const suggestedModelRef = useRef<ModelChoice | null>(null);
  const followSuggestedRef = useRef(false);
  /** Invalidates any in-flight open/restore result after navigation changes. */
  const navigationGenerationRef = useRef(0);
  const threadStartRef = useRef<{
    generation: number;
    promise: Promise<{ thread?: { id: string; cwd?: string } }>;
  } | null>(null);
  /** Bumped whenever the helm's default route moves (`tiller/defaultModel`,
      or the owner clearing the pin) so catalogue readers refetch. */
  const [catalogEpoch, setCatalogEpoch] = useState(0);
  /** Whether this helm answers `thread/model/set` for Hermes: unknown until asked once. */
  const modelSetSupported = useRef<boolean | null>(null);
  /** The same for Codex threads, which may refuse it while Hermes takes it. */
  const codexModelSetSupported = useRef<boolean | null>(null);

  /**
   * Read the helm's suggested default and let this device adopt it — unless
   * the human picked a route by hand. A manual pick of the bare `hermes-agent`
   * alias still follows the concrete default's label. Runs at startup and
   * again whenever the helm reports a new default route.
   */
  const adoptSuggestedRoute = useCallback(
    (): Promise<void> =>
      modelCatalog('routes')
        .then((catalog) => {
          const suggested = catalog.suggested;
          suggestedModelRef.current = suggested;
          if (!suggested) return;
          const adopt = shouldAdopt(!!load(KEYS.modelChosen), followSuggestedRef.current)
            // Refresh the default alias label without changing an explicit model choice.
            || (modelRef.current?.id === 'hermes-agent' && modelRef.current.provider === 'hermes' && suggested.provider === 'hermes');
          if (!adopt) return;
          setModelState(suggested);
          modelRef.current = suggested;
          save(KEYS.model, suggested);
        })
        .catch(() => undefined),
    [],
  );

  // ------------------------------------------------------------ event pump

  const queueRef = useRef<StreamEvent[]>([]);
  const frameRef = useRef(0);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Re-read the open thread in place after a replay gap: `hydrate` merges into
      what is on screen, so nothing is wiped, no skeleton shows and the scroll
      position survives (a phone waking in an idle thread). `openThread` is for
      navigation; a resync of the same thread must never look like one. */
  const resyncThread = useCallback(async (id: string) => {
    if (stateRef.current.hydrating) return; // an open is already landing the whole history
    const generation = navigationGenerationRef.current;
    try {
      const history = await resumeThread(id);
      if (navigationGenerationRef.current !== generation || stateRef.current.threadId !== id) return;
      dispatch({ t: 'hydrate', threadId: id, ...history });
    } catch {
      /* the stream is back; the next gap re-reads again */
    }
  }, []);

  /**
   * Re-read every parked approval and question. Pushes missed while the link
   * was down (or the phone slept) are not replayed past the backlog, so a run
   * could sit blocked on a prompt this tab never heard about.
   */
  const refreshPrompts = useCallback(async () => {
    const startedAt = Date.now();
    const [approvals, clarifies] = await Promise.all([pendingApprovalList(), pendingClarifyList()]);
    if (!mountedRef.current || (!approvals && !clarifies)) return;
    // A laptop that missed the helm's deadline leaves its prompts on screen (owner audit 2026-10-24).
    const held = stateRef.current;
    dispatch({
      t: 'prompts',
      startedAt,
      ...(approvals ? { approvals: withHeldLaptopPrompts(approvals, held.approvals) } : {}),
      ...(clarifies ? { clarifies: withHeldLaptopPrompts(clarifies, held.clarifies) } : {}),
    });
  }, []);

  /** Re-opens a thread whose open failed, once the link is back (see onReady). */
  const retryFailedOpenRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!enabled) return;

    const flush = () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
      const batch = queueRef.current;
      if (batch.length === 0) return;
      queueRef.current = [];
      dispatch({ t: 'events', events: batch });
    };

    const everOpened = { current: false };
    const linkUp = { current: false };
    let downTimer: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribe(
      (event) => {
        if (event.method === 'tiller/home/events') {
          publishHomeReports(event.params as HomeFeed);
          return;
        }
        if (event.method === 'tiller/laptopStatus') {
          if (getShowLaptopSessions()) {
            const status = event.params as { connected?: boolean; error?: string };
            sessionsPushedAt.current = 0;
            setSessionsError(status.connected ? null : status.error || 'Laptop disconnected. Reconnecting…');
            const id = stateRef.current.threadId;
            if (status.connected && id && /^(claude|terminal)-laptop-/.test(id)) void resyncThread(id);
          }
          return;
        }
        // Device-level, not thread-level: a completed retry promoted a new
        // hermes default (or the owner cleared the pin). Nothing in the store
        // wants it; the cached catalogue and this device's route do.
        if (event.method === 'tiller/defaultModel') {
          invalidateModelCatalog();
          setCatalogEpoch((epoch) => epoch + 1);
          void adoptSuggestedRoute();
          return;
        }
        // The host's session inventory, same body as GET /api/claude/sessions.
        // Not a transcript event: it replaces the drawer's list directly and
        // marks the list as push-fed, so opening the drawer stops re-fetching.
        if (event.method === 'tiller/sessions') {
          if (getShowLaptopSessions()) {
            sessionsPushedAt.current = Date.now();
            setSessions(parseClaudeSessions(event.params));
            setSessionsError(null);
          }
          return;
        }
        queueRef.current.push(event);
        if (!frameRef.current) frameRef.current = requestAnimationFrame(flush);
        // A turn that ends while the page is hidden must land before it is shown.
        if (!flushTimerRef.current) flushTimerRef.current = setTimeout(flush, FLUSH_FALLBACK_MS);
      },
      (up) => {
        linkUp.current = up;
        if (up) {
          if (downTimer) clearTimeout(downTimer);
          downTimer = null;
          everOpened.current = true;
          setConn('online');
          return;
        }
        // Pushes may have been missed while down — the next drawer open re-reads.
        sessionsPushedAt.current = 0;
        if (navigator.onLine === false) {
          setConn('offline');
          return;
        }
        if (!everOpened.current) {
          setConn('connecting');
          return;
        }
        downTimer ??= setTimeout(() => {
          downTimer = null;
          if (!linkUp.current) setConn((c) => (c === 'offline' ? c : 'reconnecting'));
        }, CONN_GRACE_MS);
      },
      {
        // Replay could not cover the gap: re-read the open thread so a turn
        // that ran while the tab slept shows up (hydrate merges, so repeats
        // are harmless). A restarted helm forgot everything: re-read it all.
        onReady: ({ seq, lastSeq, reconnect, resync }) => {
          const threadId = stateRef.current.threadId;
          if (threadId && (resync || needsResync(lastSeq, seq, reconnect))) void resyncThread(threadId);
          if (reconnect) {
            void refreshPrompts();
            retryFailedOpenRef.current();
          }
          if (resync) {
            invalidateModelCatalog();
            setCatalogEpoch((epoch) => epoch + 1);
            setCapabilitiesEpoch((epoch) => epoch + 1);
            void refreshThreadsRef.current();
          }
        },
        onAuthLost: () => onAuthLostRef.current?.(),
      },
    );

    const onOnline = () => setConn((c) => (c === 'offline' ? 'reconnecting' : c));
    const onOffline = () => setConn('offline');
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      stop();
      if (downTimer) clearTimeout(downTimer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (frameRef.current) cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
      queueRef.current = [];
    };
  }, [enabled, adoptSuggestedRoute, resyncThread, refreshPrompts]);

  // ----------------------------------------------------------------- prefs

  /** Persist a route as this device's pick (and remember it as recent). */
  const adoptModel = useCallback((choice: ModelChoice | null) => {
    setModelState(choice);
    modelRef.current = choice;
    followSuggestedRef.current = false;
    save(KEYS.model, choice);
    save(KEYS.modelChosen, true);
    if (choice) setRecentModels(pushRecentModel(choice));
  }, []);

  /**
   * Change the route. A Hermes thread is re-pinned in place where the helm
   * can (`thread/model/set`); a change that cannot keep the conversation
   * (another engine, another Codex provider) waits for `confirmRouteChange`
   * when there is a conversation to leave — it used to reset silently.
   * Resolves true once the route is applied, false while it awaits a yes.
   */
  const setModel = useCallback(async (choice: ModelChoice | null, opts?: { confirmed?: boolean }): Promise<boolean> => {
    const { threadId, items } = stateRef.current;
    const current = modelRef.current;
    if (sameRoute(current, choice)) {
      adoptModel(choice);
      return true;
    }
    if (routeNeedsFreshThread(threadId, current, choice)) {
      if (threadId && canRepinThread(threadId, choice) && modelSetSupported.current !== false) {
        try {
          const pinned = await rpc<{ routeLabel?: unknown }>('thread/model/set', { threadId, model: choice && choice.id !== 'hermes-agent' ? choice.id : null });
          modelSetSupported.current = true;
          dispatch({
            t: 'threadModel', threadId, model: choice && choice.id !== 'hermes-agent' ? choice.id : null,
            ...(typeof pinned?.routeLabel === 'string' && pinned.routeLabel ? { routeLabel: pinned.routeLabel } : {}),
          });
          adoptModel(choice);
          return true;
        } catch (err) {
          if (!isUnsupportedMethod(err)) {
            dispatch({ t: 'notice', notice: problem(err, 'action', "Couldn't switch this conversation's model") });
            return false;
          }
          modelSetSupported.current = false;
        }
      }
      // Leaving a conversation is the person's decision, never a side effect.
      if (!opts?.confirmed && items.length > 0) {
        setRouteChange({ choice });
        return false;
      }
      navigationGenerationRef.current += 1;
      save(KEYS.thread, null);
      dispatch({ t: 'reset', cwd: workdirRef.current });
    } else if (threadId && choice && codexModelSetSupported.current !== false && !threadId.startsWith('claude-')) {
      // Codex already takes the model per turn; a helm that remembers it per
      // thread hears too, so another device opening this thread agrees. Its
      // own flag: Codex refusing the method says nothing about Hermes re-pins.
      void rpc('thread/model/set', { threadId, model: choice.id })
        .then(() => { codexModelSetSupported.current = true; })
        .catch((err) => { if (isUnsupportedMethod(err)) codexModelSetSupported.current = false; });
    }
    setRouteChange(null);
    adoptModel(choice);
    return true;
  }, [adoptModel]);

  const confirmRouteChange = useCallback(() => {
    const pending = routeChange;
    setRouteChange(null);
    if (pending) void setModel(pending.choice, { confirmed: true });
  }, [routeChange, setModel]);
  const cancelRouteChange = useCallback(() => setRouteChange(null), []);

  // The saved route against the helm's catalogue, at launch and whenever the
  // default moves. Engine routes need only the small startup list; a direct
  // model needs the full one, read after the first screen has settled.
  useEffect(() => {
    if (!enabled) return;
    const choice = model;
    if (!choice) {
      setRouteStatus('ok');
      return;
    }
    let live = true;
    const engine = isEngineRoute(choice);
    const timer = setTimeout(() => {
      void modelCatalog(engine ? 'routes' : undefined).then((catalog) => {
        if (live && sameRoute(modelRef.current, choice)) setRouteStatus(routeAvailability(choice, catalog));
      });
    }, engine ? 0 : 2_500);
    return () => { live = false; clearTimeout(timer); };
  }, [enabled, model, catalogEpoch]);

  const setMode = useCallback((id: ModeId) => {
    setModeState(id);
    save(KEYS.mode, id);
  }, []);

  const setEffort = useCallback((level: Effort) => {
    setEffortState(level);
    save(KEYS.effort, level);
  }, []);

  const setWorkdir = useCallback((dir: string | null) => {
    setWorkdirState(dir);
    save(KEYS.cwd, dir);
    dispatch({ t: 'cwd', cwd: dir });
    if (dir) {
      const recents = (load<string[]>(KEYS.recentDirs) ?? []).filter((d) => d !== dir);
      save(KEYS.recentDirs, [dir, ...recents].slice(0, 6));
    }
  }, []);

  const recentDirs = useCallback((): string[] => load<string[]>(KEYS.recentDirs) ?? [], []);

  // --------------------------------------------------------------- threads

  const refreshThreads = useCallback(async () => {
    if (threadsRequest.current) return;
    threadsRequest.current = true;
    setThreadsLoading(true);
    setThreadsError(null);
    let visibility = getShowLaptopSessions();
    try {
      do {
        visibility = getShowLaptopSessions();
        const listing = await listThreads();
        if (visibility === getShowLaptopSessions()) {
          const previous = firstPageRef.current;
          firstPageRef.current = listing.rows;
          setThreads(listing.rows);
          // Paged in already: keep those rows (and any a new chat pushed off
          // the first page) and read on from where the owner stopped.
          if (pagedRef.current) setOlderThreads((older) => olderAfterRefresh(previous, older, listing.rows));
          else setHermesCursor(listing.hermesCursor);
        }
      } while (visibility !== getShowLaptopSessions());
    } catch {
      setThreadsError("Couldn't load conversations. Check your connection and retry.");
    } finally {
      setThreadsLoaded(true);
      setThreadsLoading(false);
      threadsRequest.current = false;
    }
  }, []);
  const refreshThreadsRef = useRef(refreshThreads);
  refreshThreadsRef.current = refreshThreads;

  /** The next page of older Hermes conversations. The first page alone held
      40 rows, so a week of chats (and the scheduler's runs) put the rest out of reach. */
  const loadOlderThreads = useCallback(async () => {
    const cursor = hermesCursorRef.current;
    if (!cursor || olderRequest.current) return;
    olderRequest.current = true;
    setOlderLoading(true);
    setOlderError(null);
    try {
      const page = await listHermesThreads(cursor);
      pagedRef.current = true;
      setOlderThreads((older) => mergeThreadPages(older, page.rows));
      setHermesCursor(page.hermesCursor);
    } catch {
      setOlderError("Couldn't load older conversations. Check your connection and retry.");
    } finally {
      olderRequest.current = false;
      setOlderLoading(false);
    }
  }, []);
  const allThreads = useMemo(() => mergeThreadPages(threads, olderThreads), [threads, olderThreads]);

  /** Re-read the host's session inventory. `ifStale` skips the GET while a
      push has already fed the list on this connection — the drawer opening is
      not a reason to hit the (registry + tmux + compositor) scan again;
      explicit actions (Retry, toggling the preference on) always fetch. */
  const refreshSessions = useCallback(async (opts?: { ifStale?: boolean }): Promise<void> => {
    if (!getShowLaptopSessions() || !capabilitiesRef.current.coding) return;
    if (opts?.ifStale && sessionsPushedAt.current > 0) return;
    setSessionsLoading(true);
    setSessionsError(null);
    try {
      const rows = await listClaudeSessions();
      if (getShowLaptopSessions()) setSessions(rows);
    } catch (err) {
      if (getShowLaptopSessions()) setSessionsError((err as Error).message);
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  const openThread = useCallback(
    async (id: string) => {
      if (!getShowLaptopSessions() && id.startsWith('terminal-')) return;
      const generation = ++navigationGenerationRef.current;
      followSuggestedRef.current = false;
      save(KEYS.thread, id);
      dispatch({ t: 'hydrating', threadId: id });
      try {
        const history = await resumeThread(id);
        if (navigationGenerationRef.current !== generation) return;
        if (!getShowLaptopSessions() && history.readOnly) { dispatch({ t: 'reset', cwd: workdirRef.current }); save(KEYS.thread, null); return; }
        dispatch({ t: 'hydrate', threadId: id, ...history });
        // The thread carries its own working directory — adopt it so the next
        // turn runs where the thread lives, not where the last one did.
        if (history.cwd) {
          setWorkdirState(history.cwd);
          save(KEYS.cwd, history.cwd);
        }
      } catch (err) {
        if (navigationGenerationRef.current !== generation) return;
        dispatch({ t: 'hydrate', threadId: id, items: [], cwd: null, name: null });
        dispatch({
          t: 'notice',
          notice: isConnectionError(err)
            ? { kind: 'error', scope: 'thread', title: "Couldn't open this conversation", message: "Can't reach your helm right now. It opens again when the connection is back.", retry: { t: 'open', threadId: id } }
            : problem(err, 'thread', "Couldn't open this conversation", { t: 'open', threadId: id }),
        });
      }
    },
    [],
  );

  retryFailedOpenRef.current = () => {
    const { notice, threadId } = stateRef.current;
    if (notice?.retry?.t === 'open' && notice.retry.threadId === threadId) void openThread(threadId);
  };

  const newThread = useCallback(() => {
    navigationGenerationRef.current += 1;
    save(KEYS.thread, null);
    // A fresh thread follows the helm's concrete default route, not whichever
    // engine/model happened to be selected for the previous conversation.
    if (followSuggestedRef.current) {
      const suggested = suggestedModelRef.current;
      setModelState(suggested);
      modelRef.current = suggested;
      save(KEYS.model, suggested);
    }
    dispatch({ t: 'reset', cwd: workdirRef.current });
  }, []);

  /**
   * Rename a thread; throws a sentence the drawer can show as it is. The
   * list is re-read either way, so it always shows the helm's truth.
   */
  const renameThread = useCallback(async (threadId: string, name: string): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      await rpc('thread/name/set', { threadId, name: trimmed });
    } catch (err) {
      throw new Error(isConnectionError(err) ? "Can't reach your helm — the name was not changed." : `Couldn't rename: ${errorText(err)}`);
    } finally {
      void refreshThreads();
    }
  }, [refreshThreads]);

  /** Archive a thread; throws a sentence the drawer can show as it is. */
  const archiveThread = useCallback(async (threadId: string): Promise<void> => {
    try {
      await rpc('thread/archive', { threadId });
    } catch (err) {
      throw new Error(isConnectionError(err) ? "Can't reach your helm — nothing was archived." : `Couldn't archive: ${errorText(err)}`);
    } finally {
      void refreshThreads();
    }
    // A paged-in row is not re-read by the refresh: it leaves here.
    setOlderThreads((older) => older.filter((row) => row.id !== threadId));
    if (stateRef.current.threadId === threadId) newThread();
  }, [newThread, refreshThreads]);

  // Read the selected terminal's process-owned conversation log.
  const showLaptopSessions = useShowLaptopSessions();
  useEffect(() => {
    if (!showLaptopSessions && (stateRef.current.readOnly || stateRef.current.threadId?.startsWith('terminal-'))) newThread();
    if (!showLaptopSessions) {
      setThreads(rows => rows.filter(row => row.id.startsWith('hermes-') || row.tillerOwned));
      // Pushes are ignored while the preference is off; forget the inventory
      // and the push mark so turning it back on fetches a fresh list.
      setSessions([]);
      setSessionsError(null);
      setSessionsLoading(false);
      sessionsPushedAt.current = 0;
    }
    void refreshThreads();
  }, [showLaptopSessions, newThread]);
  useEffect(() => {
    const id = state.threadId;
    setLinkIssue(null);
    if (!enabled || !showLaptopSessions || !id?.startsWith('terminal-')) return;
    let cancelled = false;
    let marker: string | null = null;
    let lastReadAt = 0;
    let delay = 2500;
    let timer: ReturnType<typeof setTimeout>;
    // A connection problem, so it goes to the connection strip — the old
    // "Turn failed: Live transcript unavailable" sat beside a "live" badge.
    const unavailable = 'Live transcript unavailable — showing the last received conversation; retrying.';
    const poll = async () => {
      if (cancelled) return;
      try {
        if (!stateRef.current.hydrating) {
          const status = await rpc<Record<string, unknown>>('thread/status', { threadId: id });
          const next = terminalChangeMarker(status);
          if (next !== null ? next !== marker : Date.now() - lastReadAt >= 15000) {
            const history = await resumeThread(id);
            if (!cancelled && stateRef.current.threadId === id) {
              dispatch({ t: 'hydrate', threadId: id, ...history });
              marker = history.transcriptVersion ?? next;
              lastReadAt = Date.now();
            }
          }
          if (!cancelled) setLinkIssue(null);
        }
        delay = 2500;
      } catch {
        delay = Math.min(delay * 2, 30000);
        if (!cancelled && stateRef.current.threadId === id) setLinkIssue(unavailable);
      }
      finally { if (!cancelled) timer = setTimeout(poll, delay); }
    };
    timer = setTimeout(poll, delay);
    return () => { cancelled = true; clearTimeout(timer); setLinkIssue(null); };
  }, [enabled, state.threadId, showLaptopSessions]);

  /** Resolves once the operator's suggested model (if any) is adopted —
      a first send must not race it and fall onto broken native auth. */
  const suggestedReady = useRef<Promise<void> | null>(null);

  // Restore whatever this device was last looking at; warm the caches.
  useEffect(() => {
    if (!enabled) return;
    void refreshThreads();
    // Warm the catalogue — and let a fresh device adopt the operator's
    // known-good default model instead of tripping over broken native auth.
    suggestedReady.current = adoptSuggestedRoute();
    void refreshPrompts();
    const link = new URL(window.location.href);
    const linked = link.searchParams.get('thread');
    if (linked) {
      link.searchParams.delete('thread');
      window.history.replaceState(null, '', link.pathname + link.search + link.hash);
    }
    const stored = linked || load<string>(KEYS.thread);
    if (stored) void openThread(stored);
  }, [enabled, openThread, refreshThreads, adoptSuggestedRoute, refreshPrompts]);

  useEffect(() => {
    const openLinked = (event: MessageEvent) => {
      if (event.data?.type === 'tiller:open-thread' && typeof event.data.threadId === 'string') {
        void openThread(event.data.threadId);
      }
    };
    navigator.serviceWorker?.addEventListener('message', openLinked);
    return () => navigator.serviceWorker?.removeEventListener('message', openLinked);
  }, [openThread]);

  /** Clear a retry-promoted hermes default (back to the env route) and re-read
      the catalogue so this device follows whatever the helm now suggests. */
  const resetHermesDefault = useCallback(async (): Promise<boolean> => {
    try {
      await setHermesDefault(null);
    } catch (err) {
      dispatch({ t: 'notice', notice: problem(err, 'action', "Couldn't reset the default model") });
      return false;
    }
    invalidateModelCatalog();
    setCatalogEpoch((epoch) => epoch + 1);
    await adoptSuggestedRoute();
    return true;
  }, [adoptSuggestedRoute]);

  // ----------------------------------------------------------------- turns

  /** Start a thread lazily, so an idle tab never spawns an engine session. */
  const ensureThread = useCallback(async (): Promise<string> => {
    const current = stateRef.current.threadId;
    if (current) return current;
    const generation = navigationGenerationRef.current;
    let start = threadStartRef.current;
    if (!start || start.generation !== generation) {
      start = {
        generation,
        promise: rpc<{ thread?: { id: string; cwd?: string } }>(
          'thread/start',
          threadStartParams(modelRef.current, modeRef.current, workdirRef.current),
        ),
      };
      threadStartRef.current = start;
    }
    let thread: { thread?: { id: string; cwd?: string } };
    try {
      thread = await start.promise;
    } finally {
      if (threadStartRef.current === start) threadStartRef.current = null;
    }
    if (navigationGenerationRef.current !== generation) {
      throw new Error('Thread navigation changed before the engine started.');
    }
    const id = thread?.thread?.id;
    if (!id) throw new Error('The engine did not return a thread id.');
    save(KEYS.thread, id);
    dispatch({ t: 'adopt', threadId: id });
    return id;
  }, []);

  /** Explicitly inject a real user turn into a validated tmux TUI. The row
      shows at once, as a normal send does; the helm's `terminal-<clientId>`
      echo (or the tailed transcript) replaces it rather than doubling it. */
  const sendToTerminalNow = useCallback(async (text: string) => {
    const snapshot = stateRef.current;
    const threadId = snapshot.threadId;
    const trimmed = text.trim();
    if (!threadId || !trimmed || snapshot.terminal?.available !== true) return false;
    const clientId = newClientId();
    dispatch({ t: 'push', item: terminalUserRow(clientId, trimmed) });
    try {
      await sendToTerminal(threadId, trimmed, clientId);
      return stateRef.current.threadId === threadId;
    } catch (err) {
      if (stateRef.current.threadId === threadId) {
        dispatch({ t: 'terminalDelivery', id: `local-${clientId}`, status: 'failed' });
        dispatch({ t: 'notice', notice: problem(err, 'action', "Couldn't send to the terminal") });
      }
      return false;
    }
  }, []);

  /** Durable secondary action for a live terminal, or the only action if it cannot be addressed. */
  const queueForTerminal = useCallback(async (text: string) => {
    const threadId = stateRef.current.threadId;
    const trimmed = text.trim();
    if (!threadId || !trimmed) return false;
    const clientId =
      typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`;
    try {
      await queueTurn(threadId, trimmed, clientId);
      return stateRef.current.threadId === threadId;
    } catch (err) {
      if (stateRef.current.threadId === threadId) {
        dispatch({ t: 'notice', notice: problem(err, 'action', "Couldn't queue the message") });
      }
      return false;
    }
  }, []);

  /** Escape the live TUI's active turn, then submit the replacement at its
      prompt. A newer helm sequences interrupt → settle → paste itself
      (`turn/terminal-steer`); an older one rejects the method and this client
      runs the same sequence. The row wears the steer states throughout. */
  const interruptAndSteer = useCallback(async (text: string) => {
    const snapshot = stateRef.current;
    const threadId = snapshot.threadId;
    const trimmed = text.trim();
    if (!threadId || !trimmed || snapshot.terminal?.available !== true) return false;
    const clientId = newClientId();
    const localId = `local-${clientId}`;
    dispatch({
      t: 'push',
      item: { ...terminalUserRow(clientId, trimmed), steered: true, steerDelivery: 'sending' },
    });
    try {
      try {
        await steerTerminal(threadId, trimmed, clientId);
      } catch (err) {
        if (!isUnsupportedMethod(err)) throw err;
        await rpc('turn/terminal-interrupt', { threadId });
        await new Promise((resolve) => setTimeout(resolve, 1200));
        // Navigation during the settling delay cancels background delivery.
        if (stateRef.current.threadId !== threadId) return false;
        await sendToTerminal(threadId, trimmed, clientId);
      }
      if (stateRef.current.threadId !== threadId) return false;
      dispatch({ t: 'steerDelivery', id: localId, status: 'accepted' });
      return true;
    } catch (err) {
      if (stateRef.current.threadId === threadId) {
        dispatch({ t: 'steerDelivery', id: localId, status: 'failed' });
        dispatch({ t: 'notice', notice: problem(err, 'action', "Couldn't interrupt and steer the terminal") });
      }
      return false;
    }
  }, []);

  /** Stop an identity-validated direct PTY and resume that exact session under
      Tiller's streaming Claude engine, which supports native steer/interrupt. */
  const takeOverClaude = useCallback(async () => {
    const snapshot = stateRef.current;
    const threadId = snapshot.threadId;
    const lease = snapshot.terminal?.takeover;
    if (!threadId || !lease) return false;
    try {
      await rpc('thread/takeover', { threadId, pid: lease.pid, procStart: lease.procStart });
      if (stateRef.current.threadId !== threadId) return false;
      await openThread(threadId);
      return stateRef.current.threadId === threadId && !stateRef.current.readOnly;
    } catch (err) {
      if (stateRef.current.threadId === threadId) {
        dispatch({ t: 'notice', notice: problem(err, 'action', "Couldn't take control of the terminal") });
      }
      return false;
    }
  }, [openThread]);

  // ------------------------------------------------------------- clarifies

  /** Per question: the answer in flight, or why it failed (the card shows it). */
  const [clarifyStatus, setClarifyStatus] = useState<Record<number, ClarifyStatus>>({});

  /**
   * Answer a parked question. Resolves true once the helm took it; false
   * keeps the composer's text, and the card shows why with a Retry.
   */
  const answerClarify = useCallback(async (clarify: Clarify, answer: string): Promise<boolean> => {
    const text = answer.trim();
    if (!text) return false;
    setClarifyStatus((all) => ({ ...all, [clarify.id]: { busy: true, error: null, answer: text } }));
    const forget = () => setClarifyStatus((all) => {
      const next = { ...all };
      delete next[clarify.id];
      return next;
    });
    try {
      await postClarifyAnswer(clarify.id, text);
      dispatch({ t: 'promptGone', kind: 'clarify', id: clarify.id });
      forget();
      return true;
    } catch (err) {
      if (isGoneError(err)) {
        // Answered from another device, or its run ended: nothing waits for it.
        dispatch({ t: 'promptGone', kind: 'clarify', id: clarify.id });
        forget();
        dispatch({
          t: 'notice',
          notice: { kind: 'error', scope: 'action', title: 'That question is no longer waiting', message: 'It was answered elsewhere or its run ended. Your text is still in the composer.' },
        });
        return false;
      }
      setClarifyStatus((all) => ({ ...all, [clarify.id]: { busy: false, error: actionMessage(err), answer: text } }));
      return false;
    }
  }, []);

  /** The question the open thread is parked on — Enter in the composer answers it. */
  const pendingClarify = useMemo(
    () => state.clarifies.find((c) => state.threadId != null && c.threadId === state.threadId) ?? null,
    [state.clarifies, state.threadId],
  );
  const pendingClarifyRef = useRef(pendingClarify);
  pendingClarifyRef.current = pendingClarify;

  /**
   * `opts.model` overrides the picked route for this one turn — the retry
   * path after an upstream failure; the server pins the thread to it from
   * then on.
   */
  const send = useCallback(
    async (text: string, images: Attachment[] = [], opts?: { model?: string }) => {
      const trimmed = text.trim();
      if (!trimmed && images.length === 0) return false;
      // A run parked on a question takes the next words as its answer: a new
      // turn would collide with the one that is waiting.
      const parked = pendingClarifyRef.current;
      if (parked && trimmed && images.length === 0 && !opts?.model) return answerClarify(parked, trimmed);
      if (images.length && stateRef.current.runState === 'running') {
        dispatch({ t: 'notice', notice: { kind: 'error', scope: 'action', title: 'Attachments must wait', message: 'Wait for this run to finish before sending attachments.' } });
        return false;
      }
      // A watched live session has another writer. A validated TUI receives the
      // message now; durable queueing is reserved for an unavailable terminal.
      if (stateRef.current.readOnly) {
        if (images.length) {
          dispatch({
            t: 'notice',
            notice: { kind: 'error', scope: 'action', title: 'Attachments need control', message: 'Live Claude terminals accept text only; take over for attachments.' },
          });
          return false;
        }
        return stateRef.current.terminal?.available === true
          ? sendToTerminalNow(trimmed)
          : queueForTerminal(trimmed);
      }
      const generation = navigationGenerationRef.current;

      const clientId =
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random()}`;

      const imageParts = images.map(attachmentInput);

      const localMessage = {
        t: 'push',
        item: {
          type: 'userMessage',
          id: `local-${clientId}`,
          content: [...(trimmed ? [{ type: 'text', text: trimmed }] : []), ...imageParts],
          // A photo row lands after the helm accepted it, when the helm's own
          // echo of it may already be on screen: the client id folds the two
          // into one row instead of a second copy (that read "failed" once the
          // reply arrived under the first).
          ...(images.length ? { clientId } : {}),
        },
      } as const;
      if (!images.length) dispatch(localMessage);
      // No row until the helm accepts attachments, but the line still says "Sending…".
      else dispatch({ t: 'submitting' });

      try {
        if (!modelRef.current && suggestedReady.current) await suggestedReady.current;
        if (navigationGenerationRef.current !== generation) return false;
        const threadId = await ensureThread();
        // The typed request uses the normal Hermes route, never a synthetic VAD turn.
        window.dispatchEvent(new Event('tiller:typed-turn'));
        const mode = modeById(modeRef.current);
        const choice = modelRef.current;
        const input = [
          ...(trimmed ? [{ type: 'text', text: trimmed, text_elements: [] }] : []),
          ...imageParts,
        ];
        // An explicit retry route rides every engine: the server pins the
        // thread to it, so it must reach hermes/claude threads as well.
        const override = opts?.model ? { model: opts.model } : {};
        // Claude threads take the message alone — model, effort and sandbox
        // belong to the engine's own session, fixed when the thread started.
        const started = await rpc<{ turn?: { id?: unknown } } | null>(
          'turn/start',
          threadId.startsWith('claude-') || threadId.startsWith('hermes-')
            ? { threadId, clientUserMessageId: clientId, input, ...override }
            : {
                threadId,
                clientUserMessageId: clientId,
                input,
                // User-picked effort. Codex's global config may pin one the proxy
                // upstream rejects, so a value is always sent explicitly.
                effort: effortRef.current,
                // Per-turn overrides: mode/model/cwd changes apply from the very
                // next message without starting a new thread.
                approvalPolicy: mode.approvalPolicy,
                sandboxPolicy: mode.sandboxPolicy,
                ...(workdirRef.current ? { cwd: workdirRef.current } : {}),
                ...(choice ? { model: choice.id } : {}),
                ...override,
              },
        );
        if (navigationGenerationRef.current === generation) {
          if (images.length) dispatch(localMessage);
          // The helm took it, and Codex and Claude name the turn it opened: a
          // `turn/started` lost in a stream gap no longer strands the send on
          // "Sending…" with nothing for Stop, steer or Retry to address.
          dispatch({ t: 'turnAccepted', turnId: typeof started?.turn?.id === 'string' && started.turn.id ? started.turn.id : null });
        }
        void refreshThreads();
        return true;
      } catch (err) {
        if (navigationGenerationRef.current === generation) {
          dispatch({ t: 'idle' });
          // The row itself reads "failed · retry", and a dead link shows in the
          // connection strip; a refusal from the helm (or a send with no row
          // to carry it) earns words of its own.
          if (!isConnectionError(err) || images.length) {
            dispatch({ t: 'notice', notice: problem(err, 'turn', 'Message not sent', images.length ? undefined : { t: 'resend' }) });
          }
        }
        return false;
      }
    },
    [answerClarify, ensureThread, queueForTerminal, refreshThreads, sendToTerminalNow],
  );

  /**
   * Send a transcript row's text again. A message whose turn failed is
   * replaced — its row and the rest of the failed turn leave before the new
   * echo lands, so a retry never stacks copies of the same ask. A message
   * whose turn succeeded is a genuine repeat and keeps both.
   */
  const resend = useCallback(
    async (itemId: string, opts?: { model?: string }) => {
      const snapshot = stateRef.current;
      const at = snapshot.pos[itemId];
      const item = at === undefined ? undefined : snapshot.items[at];
      const text = item ? itemText(item) : '';
      // The photos it carried go again: a retry used to resend the words alone.
      const photos = item ? rowPhotos(item) : [];
      if (!item || (!text && !photos.length)) return false;
      if (deliveryStage(item, snapshot) === 'failed') {
        dispatch({ t: 'dropFailedTurn', id: itemId });
        dispatch({ t: 'notice', notice: null });
      }
      return send(text, photos, opts);
    },
    [send],
  );

  /**
   * Resend the failed turn's text on this same thread through a model that
   * just answered a ping (`tiller/alternatives`). The server pins the thread
   * to that model from here on; the reply's footer shows the new provenance.
   * The failed row is replaced, not doubled (see `resend`).
   */
  const retryWith = useCallback(
    async (alt: ModelAlternative) => {
      const snapshot = stateRef.current;
      const turnId = snapshot.notice?.retryTurnId;
      const failed = failedUserRow(snapshot.items, snapshot, turnId);
      if (failed) return resend(failed.id, { model: alt.model });
      const text = retryTextFor(snapshot.items, turnId);
      if (!text) {
        dispatch({ t: 'notice', notice: { kind: 'error', scope: 'action', title: 'Nothing to retry', message: 'Nothing to retry in this thread.' } });
        return false;
      }
      dispatch({ t: 'notice', notice: null });
      return send(text, [], { model: alt.model });
    },
    [resend, send],
  );

  /** The turn a follow-up can join (see `turnToJoin` above the hook). */
  const turnToJoin = useCallback((threadId: string, generation: number) => waitForTurn(
    () => mountedRef.current && navigationGenerationRef.current === generation ? stateRef.current : null,
    threadId,
  ), []);

  /** Inject guidance into the running turn without stopping it. Resolves
      false only when the words were an answer to a parked question the helm
      did not take — the composer keeps them then. A follow-up typed while the
      send is still "Sending…" has no turn to join yet: its bubble shows at
      once and it waits for the turn to open — it used to vanish with the
      cleared composer, sent nowhere. */
  const steer = useCallback(async (text: string): Promise<boolean> => {
    const trimmed = text.trim();
    const parked = pendingClarifyRef.current;
    if (parked && trimmed) return answerClarify(parked, trimmed);
    const { threadId } = stateRef.current;
    if (!trimmed || !threadId) return true;
    const generation = navigationGenerationRef.current;
    const clientId = newClientId();

    dispatch({
      t: 'push',
      item: {
        type: 'userMessage',
        id: `local-${clientId}`,
        content: [{ type: 'text', text: trimmed }],
        steered: true,
        steerDelivery: 'sending',
      },
    });

    const activeTurnId = stateRef.current.activeTurnId ?? await turnToJoin(threadId, generation);
    if (!activeTurnId) {
      if (navigationGenerationRef.current === generation && stateRef.current.threadId === threadId) {
        dispatch({ t: 'steerDelivery', id: `local-${clientId}`, status: 'failed' });
        dispatch({
          t: 'notice',
          notice: { kind: 'not-steerable', message: 'No turn was running to take that follow-up, so it was not sent. Its words are in the bubble — copy them and send again.' },
        });
      }
      return true;
    }

    try {
      await rpc('turn/steer', {
        threadId,
        expectedTurnId: activeTurnId,
        clientUserMessageId: clientId,
        input: [{ type: 'text', text: trimmed, text_elements: [] }],
      });
      dispatch({ t: 'steerDelivery', id: `local-${clientId}`, status: 'accepted' });
    } catch (err) {
      dispatch({ t: 'steerDelivery', id: `local-${clientId}`, status: 'failed' });
      dispatch({
        t: 'notice',
        notice: { kind: 'not-steerable', message: (err as Error).message },
      });
    }
    return true;
  }, [answerClarify, turnToJoin]);

  /**
   * `!command` — run a shell command directly (threadless `command/exec`),
   * streamed into the transcript as a local terminal item. Works even while
   * a turn runs; the sandbox is the server's, no approval loop involved.
   */
  const execShell = useCallback(async (command: string) => {
    const trimmed = command.trim();
    if (!trimmed) return;
    const processId =
      typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`;
    const id = `term-${processId}`;

    dispatch({
      t: 'push',
      item: { type: 'tiller/term', id, command: trimmed, output: '', exitCode: null },
    });

    try {
      const result = await rpc<{ exitCode: number; stdout: string; stderr: string }>(
        'command/exec',
        {
          command: ['/usr/bin/env', 'bash', '-lc', trimmed],
          processId,
          streamStdoutStderr: true,
          ...(workdirRef.current ? { cwd: workdirRef.current } : {}),
        },
      );
      dispatch({ t: 'term/done', id, ...result });
    } catch (err) {
      dispatch({ t: 'term/done', id, exitCode: -1, stdout: '', stderr: (err as Error).message });
    }
  }, []);

  /**
   * Stop the running turn. The line reads "Stopping…" until the turn
   * settles; a helm that says nothing runs settles it at once (the phone
   * slept through the end), a refusal is shown with the local way out, and a
   * Stop it accepted but never confirms is checked against its history.
   */
  const interrupt = useCallback(async (): Promise<boolean> => {
    const threadId = stateRef.current.threadId;
    if (!threadId) return false;
    dispatch({ t: 'stopping' });
    try {
      await rpc('turn/interrupt', { threadId });
    } catch (err) {
      if (stateRef.current.threadId !== threadId) return false;
      if (isNothingToStop(err)) {
        dispatch({ t: 'markStopped' });
        return true;
      }
      dispatch({ t: 'stopFailed', message: actionMessage(err) });
      return false;
    }
    setTimeout(() => {
      const now = stateRef.current;
      if (now.threadId === threadId && now.stop && now.runState === 'running') void resyncThread(threadId);
    }, STOP_CHECK_MS);
    return true;
  }, [resyncThread]);

  /** The local way out of a turn the helm never confirmed ending. */
  const markStopped = useCallback(() => dispatch({ t: 'markStopped' }), []);

  /** Resolves once the open thread's run settles, or false at the deadline. */
  const settled = useCallback((threadId: string, timeoutMs: number) => new Promise<boolean>((resolve) => {
    const started = Date.now();
    const check = () => {
      const now = stateRef.current;
      if (now.threadId !== threadId) return resolve(false);
      if (now.runState === 'idle' && now.submittedAt == null) return resolve(true);
      if (Date.now() - started >= timeoutMs || !mountedRef.current) return resolve(false);
      setTimeout(check, 200);
    };
    check();
  }), []);

  /**
   * Retry a turn that went quiet: stop it, wait for it to settle (or mark it
   * stopped when the helm never confirms), then send the same words again on
   * this thread — through `resend`, the path every other retry takes. A
   * message whose turn this tab saw complete was answered: the run only looked
   * stuck because its end never settled here, so the run settles and the
   * thread is re-read instead — Retry used to ask the same question again.
   */
  const retryStuck = useCallback(async (): Promise<boolean> => {
    const snapshot = stateRef.current;
    const threadId = snapshot.threadId;
    if (!threadId) return false;
    const users = snapshot.items.filter((item) => item.type === 'userMessage' && !item.steered);
    const target = (snapshot.activeTurnId ? users.findLast((item) => item._turnId === snapshot.activeTurnId) : undefined) ?? users.at(-1);
    if (!target || !itemText(target)) {
      dispatch({ t: 'notice', notice: { kind: 'error', scope: 'action', title: 'Nothing to retry', message: 'Nothing to retry in this thread.' } });
      return false;
    }
    if (answeredHere(snapshot, target.id)) {
      dispatch({ t: 'markStopped' });
      void resyncThread(threadId);
      return true;
    }
    if (snapshot.runState === 'running' || snapshot.submittedAt != null) {
      await interrupt();
      const done = await settled(threadId, STOP_CONFIRM_MS);
      if (stateRef.current.threadId !== threadId) return false;
      if (!done) dispatch({ t: 'markStopped' });
      // Its turn may have ended while the Stop settled: then the answer is there.
      if (answeredHere(stateRef.current, target.id)) return true;
    }
    return resend(target.id);
  }, [interrupt, resend, resyncThread, settled]);

  const cancelQueuedMessage = useCallback(async (queueId: string) => {
    const threadId = stateRef.current.threadId;
    if (!threadId) return;
    try {
      await cancelQueued(threadId, queueId);
    } catch (err) {
      dispatch({ t: 'notice', notice: problem(err, 'action', "Couldn't cancel the queued message", { t: 'cancelQueued', queueId }) });
    }
  }, []);

  /** Explicitly inject a real user turn into a validated tmux TUI. */
  /**
   * New thread pinned to an explicit model/provider (call reflection rides a
   * proxy model — never the quota engine), then one turn on that same model.
   */
  const sendPinned = useCallback(
    async (text: string, pin: { model: string; provider: string | null }) => {
      const mode = modeById(modeRef.current);
      const thread = await rpc<{ thread?: { id: string } }>('thread/start', {
        model: pin.model,
        ...(pin.provider ? { modelProvider: pin.provider } : {}),
        ...(workdirRef.current ? { cwd: workdirRef.current } : {}),
        approvalPolicy: mode.approvalPolicy,
        sandbox: mode.sandbox,
      });
      const threadId = thread?.thread?.id;
      if (!threadId) throw new Error('The engine did not return a thread id.');
      save(KEYS.thread, threadId);
      dispatch({ t: 'adopt', threadId });
      const clientId =
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random()}`;
      dispatch({
        t: 'push',
        item: {
          type: 'userMessage',
          id: `local-${clientId}`,
          content: [{ type: 'text', text }],
        },
      });
      await rpc('turn/start', {
        threadId,
        clientUserMessageId: clientId,
        input: [{ type: 'text', text, text_elements: [] }],
        // Pinned threads ride the proxy, whose upstreams cap at 'high' —
        // a session effort of xhigh would fail the whole turn.
        effort: ['none', 'low', 'medium', 'high'].includes(effortRef.current)
          ? effortRef.current
          : 'high',
        model: pin.model,
      });
      void refreshThreads();
      return threadId;
    },
    [refreshThreads],
  );

  /**
   * `/img` `/tts` `/video` — proxy-side generation, rendered as a local
   * studio item that resolves into media (or an honest error).
   */
  const generate = useCallback(async (kind: 'image' | 'speech' | 'video', prompt: string) => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    const id = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    dispatch({
      t: 'push',
      item: { type: 'tiller/gen', id, kind, prompt: trimmed, status: 'working' },
    });

    try {
      if (kind === 'image') {
        const { path } = await genImage(trimmed);
        dispatch({ t: 'gen/update', id, patch: { status: 'done', path } });
      } else if (kind === 'speech') {
        const { path } = await genSpeech(trimmed);
        dispatch({ t: 'gen/update', id, patch: { status: 'done', path } });
      } else {
        const { taskId } = await genVideo(trimmed);
        dispatch({ t: 'gen/update', id, patch: { taskId } });
        // Video is an async task — poll until it lands or dies (~10 min cap).
        // Navigating away (or unmounting) discards the row, so stop polling too.
        const generation = navigationGenerationRef.current;
        for (let i = 0; i < 120; i++) {
          await new Promise((resolve) => setTimeout(resolve, 5000));
          if (!mountedRef.current || navigationGenerationRef.current !== generation) return;
          const state = await pollVideoTask(taskId);
          if (state.path) {
            dispatch({ t: 'gen/update', id, patch: { status: 'done', path: state.path } });
            return;
          }
          if (state.status === 'failed') {
            dispatch({
              t: 'gen/update',
              id,
              patch: { status: 'failed', error: state.error ?? 'generation failed' },
            });
            return;
          }
        }
        dispatch({ t: 'gen/update', id, patch: { status: 'failed', error: 'timed out' } });
      }
    } catch (err) {
      dispatch({ t: 'gen/update', id, patch: { status: 'failed', error: (err as Error).message } });
    }
  }, []);

  /**
   * Branch the thread at (through) an item's turn: everything after is left
   * behind, and the fork becomes the open thread.
   */
  const forkFrom = useCallback(
    async (item: { _turnId?: string }) => {
      const threadId = stateRef.current.threadId;
      if (!threadId) return;
      const choice = modelRef.current;
      try {
        const forked = await rpc<{ thread?: { id: string } }>('thread/fork', {
          threadId,
          ...(item._turnId ? { lastTurnId: item._turnId } : {}),
          ...(choice ? { model: choice.id } : {}),
          ...(choice?.provider ? { modelProvider: choice.provider } : {}),
          ...(workdirRef.current ? { cwd: workdirRef.current } : {}),
        });
        const id = forked?.thread?.id;
        if (id) {
          await openThread(id);
          void refreshThreads();
        }
      } catch (err) {
        dispatch({ t: 'notice', notice: problem(err, 'action', "Couldn't fork the conversation", { t: 'fork', ...(item._turnId ? { turnId: item._turnId } : {}) }) });
      }
    },
    [openThread, refreshThreads],
  );

  /** Approval ids with a decision in flight — the dock disables their buttons. */
  const [pendingDecisions, setPendingDecisions] = useState<ReadonlySet<number>>(() => new Set());
  /** Approval ids whose decision did not land, with the verdict to retry. */
  const [decisionErrors, setDecisionErrors] = useState<Readonly<Record<number, DecisionError>>>({});
  const decide = useCallback(async (approval: Approval, verdict: Verdict) => {
    setPendingDecisions((ids) => new Set(ids).add(approval.id));
    setDecisionErrors((all) => {
      if (!(approval.id in all)) return all;
      const next = { ...all };
      delete next[approval.id];
      return next;
    });
    try {
      await sendDecision(approval.id, decisionFor(approval.method, verdict));
      // The helm took it; the dock need not wait for the resolved push,
      // which a dropped link would hold back.
      dispatch({ t: 'promptGone', kind: 'approval', id: approval.id });
    } catch (err) {
      if (isGoneError(err)) {
        // Decided elsewhere, or its run ended: nothing waits for this answer.
        dispatch({ t: 'promptGone', kind: 'approval', id: approval.id });
      } else {
        setDecisionErrors((all) => ({ ...all, [approval.id]: { message: actionMessage(err), verdict } }));
      }
    } finally {
      setPendingDecisions((ids) => {
        const next = new Set(ids);
        next.delete(approval.id);
        return next;
      });
    }
  }, []);

  const dismissNotice = useCallback(() => dispatch({ t: 'notice', notice: null }), []);

  /** Run what the current notice's Retry names. */
  const retryNotice = useCallback(async () => {
    const snapshot = stateRef.current;
    const retry = snapshot.notice?.retry;
    if (!retry) return;
    dispatch({ t: 'notice', notice: null });
    switch (retry.t) {
      case 'resend': {
        const failed = failedUserRow(snapshot.items, snapshot, snapshot.notice?.retryTurnId);
        if (failed) {
          await resend(failed.id);
          return;
        }
        const text = retryTextFor(snapshot.items, snapshot.notice?.retryTurnId);
        if (text) await send(text);
        return;
      }
      case 'open':
        await openThread(retry.threadId);
        return;
      case 'fork':
        await forkFrom(retry.turnId ? { _turnId: retry.turnId } : {});
        return;
      case 'cancelQueued':
        await cancelQueuedMessage(retry.queueId);
        return;
      case 'stop':
        await interrupt();
        return;
    }
  }, [cancelQueuedMessage, forkFrom, interrupt, openThread, resend, send]);

  const liveSession = state.readOnly ? sessions.find(session => session.id === state.threadId) : undefined;
  const visibleState = liveSession?.agentStatus ? { ...state, runState: liveSession.agentStatus === 'busy' ? 'running' as const : 'idle' as const } : state;
  return {
    state: visibleState,
    conn,
    linkIssue,
    threads: allThreads,
    threadsLoaded,
    capabilities,
    threadsLoading,
    threadsError,
    /** Older Hermes conversations exist past what the drawer shows. */
    olderThreadsAvailable: hermesCursor !== null,
    olderThreadsLoading: olderLoading,
    olderThreadsError: olderError,
    loadOlderThreads,
    sessions,
    sessionsLoading,
    sessionsError,
    refreshSessions,
    model,
    modeId,
    effort,
    workdir,
    setModel,
    setMode,
    setEffort,
    setWorkdir,
    recentDirs,
    recentModels,
    routeUnavailable: routeStatus === 'unavailable',
    routeChange,
    confirmRouteChange,
    cancelRouteChange,
    catalogEpoch,
    resetHermesDefault,
    refreshThreads,
    openThread,
    newThread,
    renameThread,
    archiveThread,
    send,
    resend,
    retryWith,
    steer,
    execShell,
    generate,
    forkFrom,
    interrupt,
    markStopped,
    retryStuck,
    cancelQueued: cancelQueuedMessage,
    sendPinned,
    sendToTerminalNow,
    queueForTerminal,
    interruptAndSteer,
    takeOverClaude,
    decide,
    pendingDecisions,
    decisionErrors,
    pendingClarify,
    clarifyStatus,
    answerClarify,
    dismissNotice,
    clearUndeliveredSteer: () => dispatch({ t: 'clearUndeliveredSteer' }),
    retryNotice,
  };
}

export type Helm = ReturnType<typeof useHelm>;
export type { HelmState };
