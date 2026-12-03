import type { TItem } from './protocol';
import { itemText } from './itemText';

/** `id` is a render key: it survives the optimistic user row being swapped for
    its server echo (see `localId` in store.ts), so the turn keeps its mount. */
export type TurnGroup = { id: string; user?: TItem; items: TItem[] };

/** Group existing events without sorting, dropping or manufacturing them. */
export function groupTurns(items: TItem[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  for (const item of items) {
    const tail = groups.at(-1);
    if (item.type === 'userMessage' && !item.steered) {
      groups.push({ id: typeof item.localId === 'string' ? item.localId : item.id, user: item, items: [] });
    } else if (tail) {
      tail.items.push(item);
    } else {
      groups.push({ id: item.id, items: [item] });
    }
  }
  return groups;
}

/**
 * The user text a failed turn should be resent with: the last (non-steering)
 * user message stamped with that turn, else the last user message in the
 * thread — a live optimistic echo carries no `_turnId`, and a failed turn is
 * always the newest one while its notice is still showing.
 */
export function retryTextFor(items: TItem[], turnId?: string | null): string | null {
  const users = items.filter(item => item.type === 'userMessage' && !item.steered);
  const target = (turnId ? users.findLast(item => item._turnId === turnId) : undefined) ?? users.at(-1);
  if (!target) return null;
  const text = itemText(target);
  return text || null;
}

export type DeliveryStage = 'sending' | 'sent' | 'failed' | 'done';

/**
 * Where a user message stands on its way to an answer.
 *
 *  - `sending`: the optimistic `local-*` row nobody has acknowledged yet;
 *  - `sent`: its turn is running (the row carries a `_turnId`, or an engine
 *    that echoes user messages has already swapped the optimistic twin);
 *  - `failed`: the turn that carried it ended `failed` — or a row born in this
 *    tab was never claimed by any turn and nothing is running any more (the
 *    `turn/start` call itself was refused), or the terminal paste was refused;
 *  - `done`: everything else. Only what the store can prove reads as a
 *    failure, so a delivered message never wears a false one.
 */
export function deliveryStage(
  item: TItem,
  state: { runState: 'idle' | 'running'; activeTurnId?: string | null },
): DeliveryStage {
  if (item.type !== 'userMessage' || item.steered) return 'done';
  // Pasted into a terminal-owned session: no turn of ours will ever claim it.
  // The optimistic row reads `sending` until an echo (the helm's immediate
  // one or the tailed transcript) swaps it in; a refused paste reads failed.
  if (item.terminalInjected === true) {
    if (item.terminalDelivery === 'failed') return 'failed';
    return item.id.startsWith('local-') ? 'sending' : 'done';
  }
  const status = item._turnStatus;
  if (status === 'failed') return 'failed';
  if (status === 'inProgress') return 'sent';
  if (status != null) return 'done';
  const running = state.runState === 'running';
  const local = item.id.startsWith('local-');
  if (item._turnId != null) return running ? 'sent' : local ? 'failed' : 'done';
  if (local) return running ? 'sending' : 'failed';
  return running ? 'sent' : 'done';
}

/**
 * The user row a retry should replace: the failed turn's own (non-steering)
 * message when the notice names the turn, else the newest user row whose
 * delivery stage reads `failed`. A completed turn's message is never offered.
 */
export function failedUserRow(
  items: TItem[],
  state: { runState: 'idle' | 'running'; activeTurnId?: string | null },
  turnId?: string | null,
): TItem | undefined {
  const failed = (item: TItem) =>
    item.type === 'userMessage' && !item.steered && deliveryStage(item, state) === 'failed';
  const own = turnId ? items.findLast(item => item._turnId === turnId && failed(item)) : undefined;
  return own ?? items.findLast(failed);
}

export function turnOutcome(group: TurnGroup): string {
  const status = group.items.findLast(item => item._turnStatus != null)?._turnStatus;
  if (status === 'completed') return '';
  if (status === 'failed') return 'failed';
  if (status === 'interrupted') return 'stopped';
  if (group.items.some(item => item.type === 'tiller/sys' && item.kind === 'interrupted')) return 'stopped';
  return '';
}

// ------------------------------------------------------------------ steps

/** Agent work that renders as one-line steps. */
export const STEP_KINDS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch']);
/** Reasoning between steps folds with them: it is the agent thinking between commands. */
const FOLDABLE = STEP_KINDS;
/** A run needs this many steps before it folds — two rows are not a wall. */
export const FOLD_MIN = 3;

export type TurnSegment =
  | { kind: 'item'; item: TItem }
  | { kind: 'steps'; id: string; items: TItem[] };

export type StepState = 'running' | 'done' | 'failed' | 'declined' | 'unknown';

/** One status for every step kind — the glyph and the summary read this. */
export function stepState(item: TItem, active = false): StepState {
  const status = String(item.status ?? '');
  const exit = item.exitCode;
  if (status === 'declined') return 'declined';
  if (status === 'failed' || item.success === false || (typeof exit === 'number' && exit !== 0) || (item.error != null && item.error !== false)) return 'failed';
  if (status === 'inProgress' || status === 'running' || (active && item.type !== 'reasoning')) return 'running';
  if (status === 'completed' || status === 'done' || exit === 0 || item.type === 'reasoning' || item.type === 'webSearch') return 'done';
  return 'unknown';
}

/**
 * Fold runs of finished steps so fifteen commands read as one line ("Ran 14
 * commands · 2m 10s") instead of a screen. Order is untouched and nothing is
 * dropped; the step still producing output, prose, media and everything else
 * stay where they were. A run's key is its first item, so it keeps its mount
 * (and an opened group stays open) while the run grows.
 */
export function foldSteps(items: TItem[], activeItemId: string | null = null): TurnSegment[] {
  const out: TurnSegment[] = [];
  let run: TItem[] = [];
  const flush = () => {
    const steps = run.filter((item) => STEP_KINDS.has(item.type)).length;
    if (steps >= FOLD_MIN) out.push({ kind: 'steps', id: `steps-${run[0].id}`, items: run });
    else for (const item of run) out.push({ kind: 'item', item });
    run = [];
  };
  for (const item of items) {
    const settled = item.id !== activeItemId && stepState(item) !== 'running';
    if (FOLDABLE.has(item.type) && settled) {
      run.push(item);
      continue;
    }
    flush();
    out.push({ kind: 'item', item });
  }
  flush();
  return out;
}

export type StepSummary = { label: string; failed: number; durationMs: number | null };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Ran 14 commands, edited 3 files" with failures counted and durations summed. */
export function summarizeSteps(items: TItem[]): StepSummary {
  let commands = 0, tools = 0, searches = 0, failed = 0, total = 0, timed = 0;
  const files = new Set<string>();
  for (const item of items) {
    if (item.type === 'commandExecution') commands++;
    else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') tools++;
    else if (item.type === 'webSearch') searches++;
    else if (item.type === 'fileChange') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      for (const change of changes) files.add(String((change as { path?: unknown })?.path ?? item.id));
      if (!changes.length) files.add(item.id);
    }
    if (item.type !== 'reasoning' && stepState(item) === 'failed') failed++;
    if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0) {
      total += item.durationMs;
      timed++;
    }
  }
  const parts = [
    commands && `ran ${plural(commands, 'command')}`,
    files.size && `edited ${plural(files.size, 'file')}`,
    tools && `used ${plural(tools, 'tool')}`,
    searches && `searched ${plural(searches, 'time')}`,
  ].filter(Boolean) as string[];
  const label = parts.join(', ') || 'worked';
  return { label: label[0].toUpperCase() + label.slice(1), failed, durationMs: timed ? total : null };
}

/** Right-aligned step durations: "<1s", "4.2s", "36s", "2m 10s", "1h 5m". */
export function stepDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return '<1s';
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  const roundedSeconds = Math.round(seconds);
  if (roundedSeconds < 60) return `${roundedSeconds}s`;
  const minutes = Math.floor(roundedSeconds / 60);
  if (minutes < 60) {
    const rest = roundedSeconds % 60;
    return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}
