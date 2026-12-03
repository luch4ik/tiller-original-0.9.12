/**
 * Codex thread history in the one shape both clients read: `thread.turns`
 * holds the whole conversation (web `resumeThread`, Compose `hydrate`).
 *
 * Codex 0.16x deprecates full-history hydration for paginated threads: a
 * `thread/resume` without `excludeTurns` still answers with every turn, plus a
 * `deprecationNotice` asking clients to page with `thread/turns/list`. While
 * codex keeps hydrating, history passes through untouched. A codex that stops
 * — answering with no turns but a backwards cursor, or refusing the request —
 * has its turns paged in here, so neither client learns a second dialect.
 */

export type CodexRpc = (method: string, params: unknown) => Promise<unknown>;

/** One `thread/turns/list` page; codex accepts at least 1000, 100 keeps each reply small. */
export const CODEX_TURN_PAGE = 100;
/** A cursor that never ends must not spin forever: 2000 pages is 200k turns. */
const CODEX_TURN_PAGES_MAX = 2_000;
/** What a codex that refuses full hydration would say (its deprecation names both). */
const HYDRATION_REFUSED = /excludeTurns|full[- ]history hydration|thread\/turns\/list/i;

/** Every turn of a paginated thread, oldest first, items included. */
export async function pageCodexTurns(rpc: CodexRpc, threadId: string): Promise<unknown[]> {
  const turns: unknown[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < CODEX_TURN_PAGES_MAX; page++) {
    const result = (await rpc('thread/turns/list', {
      threadId,
      sortDirection: 'asc',
      itemsView: 'full',
      limit: CODEX_TURN_PAGE,
      ...(cursor ? { cursor } : {}),
    })) as { data?: unknown[]; nextCursor?: unknown } | null;
    if (Array.isArray(result?.data)) turns.push(...result.data);
    cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
    if (!cursor) break;
  }
  return turns;
}

/**
 * Codex 0.16x reports the model a thread last ran on as `thread.model`. Both
 * clients read `thread.model` as the route a thread is pinned to (Claude and
 * Hermes report it that way) and would put a codex thread's last model in the
 * header and model chip even when the next turn rides the picked model. It is
 * kept as `codexModel`, which nothing misreads.
 */
export function codexThreadForClients<T>(result: T): T {
  const thread = (result as { thread?: unknown } | null)?.thread;
  if (!thread || typeof thread !== 'object') return result;
  const run = codexRunState(thread);
  if (!('model' in thread) && !run) return result;
  const { model, ...rest } = thread as Record<string, unknown>;
  const shaped = 'model' in thread ? { ...rest, codexModel: model ?? null } : rest;
  return { ...(result as object), thread: { ...shaped, ...run } } as T;
}

/**
 * Codex's runtime status (`thread.status`: `active` while a turn runs) as the run verdict both
 * clients read on a re-read — `running` / `activeTurnId`, the way Hermes and Claude say it. A
 * client whose stream missed the turn's end (an app left mid-stream, a replay window outrun)
 * settles it from this instead of showing "Working…" for good. Null when codex does not say.
 */
export function codexRunState(thread: unknown): { running: boolean; activeTurnId: string | null } | null {
  const status = (thread as { status?: unknown } | null)?.status as { type?: unknown } | null | undefined;
  if (!status || typeof status !== 'object' || typeof status.type !== 'string') return null;
  if (status.type !== 'active') return { running: false, activeTurnId: null };
  const turns: any[] = Array.isArray((thread as { turns?: unknown }).turns) ? (thread as { turns: any[] }).turns : [];
  const live = turns.findLast((turn) => turn?.status === 'inProgress');
  return { running: true, activeTurnId: typeof live?.id === 'string' ? live.id : null };
}

/** `thread/resume` / `thread/read` with the history the clients expect. */
export async function codexHistory(rpc: CodexRpc, method: 'thread/resume' | 'thread/read', params: any): Promise<unknown> {
  const wantsTurns = method === 'thread/resume' ? params?.excludeTurns !== true : params?.includeTurns === true;
  let result: any;
  let metadataOnly = false;
  try {
    result = await rpc(method, params ?? null);
  } catch (err) {
    if (!wantsTurns || !HYDRATION_REFUSED.test(String((err as Error)?.message ?? ''))) throw err;
    result = await rpc(method, method === 'thread/resume' ? { ...params, excludeTurns: true } : { ...params, includeTurns: false });
    metadataOnly = true;
  }
  const thread = result?.thread;
  const empty = thread && typeof thread.id === 'string' && !(Array.isArray(thread.turns) && thread.turns.length);
  if (wantsTurns && empty) {
    if (metadataOnly || (method === 'thread/resume' && result?.turnsBackwardsCursor)) {
      thread.turns = await pageCodexTurns(rpc, thread.id);
    } else if (method === 'thread/read' && thread.historyMode === 'paginated' && thread.preview) {
      // A read carries no cursor to prove history exists; a failed probe keeps the empty answer.
      thread.turns = await pageCodexTurns(rpc, thread.id).catch(() => thread.turns ?? []);
    }
  }
  return codexThreadForClients(result);
}
