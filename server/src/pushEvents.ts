/** The conversation a tap should open: Hermes and Claude name it on the event,
 * Codex inside an approval's own params. */
function threadOf(params: any): string | undefined {
  const id = params?.threadId ?? params?.params?.threadId;
  return typeof id === 'string' && id ? id : undefined;
}

/** What a notification may say about a thread. */
export type ThreadInfo = {
  /** The display name the clients show for it (session namer, rename, gateway title). */
  name?: string;
  /** A live terminal or laptop session the helm only watches, not a conversation a Tiller client started. */
  session?: boolean;
};

const NAME_MAX = 60;
const SESSION_THREAD = /^(?:claude|terminal)-/;

function displayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.replace(/\s+/g, ' ').trim();
  if (!name) return undefined;
  return name.length > NAME_MAX ? name.slice(0, NAME_MAX - 1).trimEnd() + '…' : name;
}

/** Without an inventory row: terminal panes and the laptop's sessions are watched, not started here. */
function watchedSession(threadId: string): boolean {
  return threadId.startsWith('terminal-') || threadId.startsWith('claude-laptop-');
}

/**
 * Names and kinds of the threads this helm has talked about, learnt from what it already tells
 * its clients: renames, thread starts, the live-session inventory (`tiller/sessions`, whose titles
 * the session namer chose, on the laptop and relayed by a bridge) and thread lists/resumes answered
 * over RPC. Unnamed "Turn finished" cards from eight watched laptop sessions were indistinguishable
 * (owner audit 2026-10-24); this is what lets a card say which session it is.
 */
export class ThreadDirectory {
  private readonly rows = new Map<string, ThreadInfo>();

  constructor(private readonly limit = 2000) {}

  private put(id: unknown, info: { name?: string | null; session?: boolean }): void {
    if (typeof id !== 'string' || !id) return;
    const next: ThreadInfo = { ...this.rows.get(id) };
    if (info.name === null) delete next.name;
    else if (info.name !== undefined) next.name = info.name;
    if (info.session !== undefined) next.session = info.session;
    // Most recently mentioned last, so the bound drops the longest-silent thread.
    this.rows.delete(id);
    this.rows.set(id, next);
    if (this.rows.size > this.limit) this.rows.delete(this.rows.keys().next().value!);
  }

  /** Learn from an event the helm broadcast. */
  observe(method: string, params: any): void {
    if (method === 'thread/name/updated') {
      // Codex says `threadName`, the other engines `name`; a cleared name clears ours.
      this.put(params?.threadId, { name: displayName(params?.name ?? params?.threadName) ?? null });
    } else if (method === 'thread/started') {
      const name = displayName(params?.thread?.name ?? params?.thread?.title);
      if (name) this.put(params?.thread?.id, { name });
    } else if (method === 'tiller/sessions' && Array.isArray(params?.sessions)) {
      for (const row of params.sessions) {
        if (typeof row?.id !== 'string' || !SESSION_THREAD.test(row.id)) continue;
        this.put(row.id, { name: displayName(row.agentName ?? row.title ?? row.live?.name), session: row.ours !== true });
      }
    }
  }

  /** Learn from an RPC answer: the drawer's thread list and each opened thread name their threads. */
  observeResult(method: string, result: any): void {
    if (method === 'thread/list' && Array.isArray(result?.data)) {
      for (const row of result.data) {
        const name = displayName(row?.name);
        if (name) this.put(row?.id, { name });
      }
    } else if (method === 'thread/resume' || method === 'thread/read' || method === 'thread/start') {
      const name = displayName(result?.thread?.name ?? result?.thread?.title);
      if (name) this.put(result?.thread?.id, { name });
    }
  }

  get(threadId: string): ThreadInfo | undefined {
    return this.rows.get(threadId);
  }
}

export type NotificationOptions = {
  /** What is known about a thread (see ThreadDirectory). */
  thread?: (threadId: string) => ThreadInfo | undefined;
  /** False: turns finishing in watched laptop/terminal sessions raise nothing (`TILLER_NOTIFY_SESSION_TURNS=0`). */
  sessionTurns?: boolean;
};

export type NotificationPayload = {
  title: string; body: string; tag: string; threadId?: string;
  /** `turn` for a turn card. */
  kind?: string;
  /** The turn finished in a watched laptop/terminal session. */
  session?: boolean;
};

/**
 * Hermes' process receipts (`[Background job proc_…] Background process finished (exit 0)`) are
 * plumbing, not news: the agent reports what the job produced in its own turn, and the transcript
 * still shows each receipt as a card. They were 45 of the 46 alerts in the window, a few delivered
 * twice (owner 2026-11-05: "less notifications about background stuff").
 */
function backgroundReceipt(title: unknown): boolean {
  return typeof title === 'string' && /^background (?:job|process)\b/i.test(title.trim());
}

export function notificationPayload(method: string, params: any, away: boolean, options: NotificationOptions = {}): NotificationPayload | null {
  const threadId = threadOf(params);
  const open = threadId ? { threadId } : {};
  const info = threadId ? options.thread?.(threadId) : undefined;
  const named = (title: string) => (info?.name ? `${title} · ${info.name}` : title);
  const scoped = (base: string, id?: unknown) => base + (threadId ? '-' + threadId : '') + (id == null ? '' : '-' + String(id));
  // Prompt tags name one prompt for a helm boot; the Android listener checks replayed and missed
  // prompts against /api/notify/pending by exactly this tag, so keep the two in step.
  // A Hermes approval keys on the gateway's own id (`key`), so the re-announce after a helm restart
  // (fresh local id) replaces its card instead of raising a second one.
  if (method === 'tiller/approvalRequested') return { title: named('Approval needed'), body: 'Your assistant is waiting for your approval.', tag: scoped('tiller-approval', typeof params?.key === 'string' && params.key ? params.key : params?.id), ...open };
  if (method === 'tiller/clarifyRequested') return { title: named('Question from your assistant'), body: 'Open this workspace to answer.', tag: scoped('tiller-clarify', params?.id), ...open };
  if (method === 'tiller/inputRequested') return { title: named('Input needed'), body: 'Your live session is waiting for an answer.', tag: scoped('tiller-input', params?.id), ...open };
  // A scheduled update is what the owner asked to be told about, present or
  // away. One tag per delivery: two updates are two notifications, not one
  // replacing the other.
  if (method === 'tiller/delivery') {
    if (backgroundReceipt(params?.title)) return null;
    const key = params?.id ?? threadId;
    return { title: String(params?.title || 'Hermes update').slice(0, 120), body: String(params?.body ?? ''), tag: 'tiller-delivery' + (key == null ? '' : '-' + String(key)), ...open };
  }
  // The daily digest raises its own notification, with its summary.
  if (method === 'turn/completed' && away && !String(params?.turn?.id ?? '').startsWith('hermes-turn-digest-')) {
    const session = threadId ? (info?.session ?? watchedSession(threadId)) : false;
    if (session && options.sessionTurns === false) return null;
    const status = params?.turn?.status;
    return {
      title: named(status === 'completed' ? 'Turn finished' : status === 'failed' ? 'Turn failed' : 'Turn ended'),
      body: session ? 'Laptop session · open it for the result.' : 'Open this conversation for the result.',
      // One card per thread, the latest turn replacing the one before (11 cards in 80 minutes, owner audit 2026-10-24).
      tag: threadId ? 'tiller-turn-' + threadId : scoped('tiller-turn', params?.turn?.id),
      kind: 'turn',
      ...(session ? { session: true } : {}),
      ...open,
    };
  }
  return null;
}

/**
 * What is waiting for the owner, as the notifications the helm raised (or would have raised) for
 * it: same titles and tags. The away listener re-raises from this what it never showed.
 */
export function pendingNotifications(approvals: unknown[], clarifies: unknown[], options: NotificationOptions = {}): NotificationPayload[] {
  return [
    ...approvals.map((row) => notificationPayload('tiller/approvalRequested', row, true, options)),
    ...clarifies.map((row) => notificationPayload('tiller/clarifyRequested', row, true, options)),
  ].filter((payload): payload is NotificationPayload => payload != null);
}
