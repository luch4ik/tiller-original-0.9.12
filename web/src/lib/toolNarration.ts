import { useEffect, useSyncExternalStore } from 'react';
import { toolArgumentsText, toolEvidenceText } from './toolPresentation';
import { redactSecrets } from './redact';
import { commandLabel } from './commandLabel';

/**
 * Plain-language activity for tool items. The helm asks a small model for a
 * "doing" line and a "done" line per tool call; this store batches requests,
 * remembers answers per item and status, and never blocks rendering: rows
 * fall back to a heuristic preview until the narration lands.
 */
export type Narration = { doing: string; done: string };
export type NarrationInput = { id: string; type: string; tool?: string; args?: string; output?: string; status?: string };
export const TOOL_TYPES = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall']);

function statusOf(item: any): string {
  const raw = String(item?.status ?? '');
  if (raw === 'inProgress' || raw === 'running') return 'running';
  if (raw === 'failed' || (typeof item?.exitCode === 'number' && item.exitCode !== 0) || item?.success === false) return 'failed';
  return raw === 'completed' || raw === 'done' ? 'completed' : raw === 'declined' ? 'declined' : 'unknown';
}
function commandText(item: any): string {
  const command = item?.command;
  return Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : '';
}
/** Tool text is redacted before leaving the client and again by the server. */
export function narrationInput(item: any): NarrationInput | null {
  if (!item || !TOOL_TYPES.has(item.type) || typeof item.id !== 'string') return null;
  const status = statusOf(item);
  switch (item.type) {
    case 'commandExecution':
      return { id: item.id, type: item.type, tool: 'shell', args: commandText(item), output: status === 'running' ? '' : String(item.aggregatedOutput ?? ''), status };
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes.map((c: any) => `${c?.kind ?? 'edit'} ${c?.path ?? ''}`.trim()).join('\n') : '';
      return { id: item.id, type: item.type, tool: 'edit', args: changes, output: status === 'running' ? '' : status, status };
    }
    default:
      return { id: item.id, type: item.type, tool: String(item.tool ?? item.name ?? 'tool'), args: toolArgumentsText(item.arguments), output: status === 'running' ? '' : toolEvidenceText(item.result), status };
  }
}
/** A row is re-narrated when its status changes or its output grows, never per render. */
export function narrationKey(input: NarrationInput): string {
  return JSON.stringify([input.id, input.status, input.type, input.tool, redactSecrets(input.args ?? '').slice(0, 1200), redactSecrets(input.output ?? '').slice(0, 1600)]);
}
/**
 * Shown until the model answers, and when the lane is down. Describes the
 * action only — the row's glyph and result carry success or failure — and is
 * derived from the item itself, so a screen of steps no longer reads "Command
 * finished" fourteen times. MCP tools keep category words: their arguments
 * are never echoed, and "returned" never claims the job behind them worked.
 */
export function fallbackNarration(item: any): Narration {
  if (item?.type === 'commandExecution') return commandLabel(item.command);
  if (item?.type === 'fileChange') return fileChangeLabel(item);
  const tool = String(item?.tool ?? item?.name ?? '').toLowerCase();
  const query = /search/.test(tool) ? searchQuery(item?.arguments) : '';
  if (query) return { doing: `Searching “${query}”`, done: `Searched “${query}”` };
  const [doing, done] = /skill/.test(tool) ? ['Loading skill guidance', 'Skill guidance loaded']
    : /search/.test(tool) ? ['Searching', 'Search returned']
    : /patch|write|replace/.test(tool) ? ['Updating files', 'File operation finished']
    : /read/.test(tool) ? ['Reading files', 'Read finished']
    : /terminal|exec|shell/.test(tool) ? ['Running command', 'Ran a command']
    : /process/.test(tool) ? ['Checking background task', 'Background check returned']
    : /video|image|generat/.test(tool) ? ['Running media tool', 'Media tool returned']
    : /browser|web/.test(tool) ? ['Using browser', 'Browser step finished']
    : tool ? [`Using ${humanTool(tool)}`, `Used ${humanTool(tool)}`]
    : ['Running tool', 'Tool returned'];
  return { doing, done };
}

/** A search names what it looked for: the query is the useful part of the row, not "Search returned". */
function searchQuery(args: unknown): string {
  let data: any = args;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return ''; } }
  const q = data && typeof data === 'object' ? data.query ?? data.q ?? data.pattern : null;
  if (typeof q !== 'string') return '';
  const one = redactSecrets(q).replace(/\s+/g, ' ').trim();
  return one.length > 60 ? one.slice(0, 59) + '…' : one;
}

/** `mcp__home__lights_off` → "lights off": the tool's own name, made readable. */
function humanTool(tool: string): string {
  const name = tool.split(/__|\./).filter(Boolean).at(-1) ?? tool;
  return name.replace(/[_-]+/g, ' ').trim().slice(0, 40) || 'a tool';
}

function fileChangeLabel(item: any): Narration {
  const changes: any[] = Array.isArray(item?.changes) ? item.changes : [];
  const kind = (change: any) => String(typeof change?.kind === 'object' ? change?.kind?.type : change?.kind ?? 'update');
  const name = (change: any) => String(change?.path ?? '').split('/').filter(Boolean).at(-1) ?? 'a file';
  if (changes.length === 1) {
    const only = changes[0];
    const file = name(only);
    if (kind(only) === 'add') return { doing: `Creating ${file}`, done: `Created ${file}` };
    if (kind(only) === 'delete') return { doing: `Deleting ${file}`, done: `Deleted ${file}` };
    return { doing: `Editing ${file}`, done: `Edited ${file}` };
  }
  if (changes.length > 1) return { doing: `Editing ${changes.length} files`, done: `Edited ${changes.length} files` };
  return { doing: 'Updating files', done: 'File operation finished' };
}

type Post = (items: NarrationInput[]) => Promise<Record<string, Narration>>;
export function createNarrationStore(post: Post, delayMs = 700, schedule: (fn: () => void, ms: number) => unknown = setTimeout, now = Date.now) {
  const answers = new Map<string, Narration>();
  const asked = new Set<string>();
  const queue = new Map<string, NarrationInput>();
  const listeners = new Set<() => void>();
  const failures = new Map<string, {count: number; retryAt: number}>();
  const previous = new Map<string, Narration>();
  let busy = false, generation = 0;
  let version = 0;
  let timer: unknown = null;
  const notify = () => { version++; listeners.forEach(l => l()); };
  const flush = async () => {
    timer = null;
    if (busy) return;
    const batch = [...queue.entries()].slice(0, 12);
    for (const [key] of batch) queue.delete(key);
    if (!batch.length) return;
    busy = true;
    const epoch = generation;
    let result: Record<string, Narration> = {};
    try { result = await post(batch.map(([, input]) => ({...input, args: redactSecrets(input.args ?? '').slice(0, 1200), output: redactSecrets(input.output ?? '').slice(0, 1600)}))); } catch { /* fallback text stays */ }
    busy = false;
    if (epoch !== generation) {
      if (queue.size && timer === null) timer = schedule(() => void flush(), delayMs);
      return;
    }
    for (const [key, input] of batch) {
      const value = result[input.id];
      if (value && value.doing) {
        const safe = {doing: redactSecrets(value.doing), done: redactSecrets(value.done)};
        answers.set(key, safe); previous.set(input.id, safe); failures.delete(key);
      } else {
        const count = (failures.get(key)?.count ?? 0) + 1;
        failures.set(key, {count, retryAt: now() + Math.min(300_000, 30_000 * 2 ** (count - 1))});
      }
      asked.delete(key);
    }
    if (queue.size) timer = schedule(() => void flush(), delayMs);
    notify();
  };
  /** What a row shows now. Pure: rendering must never queue work (React may
      render a row many times, or throw the render away). */
  const peek = (input: NarrationInput, key = narrationKey(input)): Narration | null => {
    const hit = answers.get(key);
    if (hit) return hit;
    // The previous status's answer keeps the row steady while the new one loads.
    return previous.get(input.id) ?? null;
  };
  /** Ask the lane for this row's line, once per status/output; called from an effect. */
  const request = (input: NarrationInput, key = narrationKey(input)): void => {
    if (answers.has(key) || asked.has(key) || queue.size >= 120) return;
    const failed = failures.get(key);
    if (failed && (failed.count >= 3 || failed.retryAt > now())) return;
    asked.add(key);
    queue.set(key, {...input,args:redactSecrets(input.args ?? '').slice(0,1200),output:redactSecrets(input.output ?? '').slice(0,1600)});
    if (answers.size > 4000) { for (const k of answers.keys()) { if (answers.size <= 3000) break; answers.delete(k); } }
    for (const map of [previous, failures]) {
      while (map.size > 3000) map.delete(map.keys().next().value!);
    }
    if (timer === null && !busy) timer = schedule(() => void flush(), delayMs);
  };
  return {
    peek,
    request,
    /** peek + request in one call — for tests and non-React callers. */
    get(item: any): Narration | null {
      const input = narrationInput(item);
      if (!input) return null;
      const key = narrationKey(input);
      request(input, key);
      return peek(input, key);
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    version: () => version,
    pending: () => queue.size,
    clear() { generation++; answers.clear(); asked.clear(); queue.clear(); previous.clear(); failures.clear(); notify(); },
  };
}

async function postNarration(items: NarrationInput[]): Promise<Record<string, Narration>> {
  const r = await fetch('/api/tools/narrate', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }), signal: AbortSignal.timeout(65_000) });
  if (!r.ok) throw Error('narration unavailable');
  return (await r.json()).narration ?? {};
}
const store = createNarrationStore(postNarration);
/** Called when authentication/workspace context ends; never carry narration into another login. */
export function clearNarrations() { store.clear(); }

/** Reactive narration for one tool item; null until the first answer, then steady. */
export function useNarration(item: any, enabled: boolean): Narration | null {
  useSyncExternalStore(store.subscribe, store.version, () => 0);
  const input = enabled ? narrationInput(item) : null;
  const key = input ? narrationKey(input) : null;
  // The request is a side effect — it queues a network batch and a timer — so
  // it runs after commit, never from render. After every commit on purpose:
  // request() is a few map lookups, and re-asking on a later render is how a
  // row retries once a lane failure's back-off has passed.
  useEffect(() => {
    if (input && key) store.request(input, key);
  });
  return input && key ? store.peek(input, key) : null;
}
