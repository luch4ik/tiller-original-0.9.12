import { createHash } from 'node:crypto';
import { redactSecrets } from '../../web/src/lib/redact.js';

/**
 * Plain-language activity for tool calls. A small model turns each tool
 * call/result into two short lines: what it is doing (present participle)
 * and what came of it. Presentation only: the raw item is untouched and
 * stays one tap away in the clients.
 */
export type NarrationInput = { id: string; type: string; tool?: string; args?: string; output?: string; status?: string };
export type Narration = { doing: string; done: string };

export const NARRATION_MODEL = process.env.TILLER_TOOL_NARRATION_MODEL || 'oai/gpt-5.6-luna';
export const NARRATION_EFFORT = process.env.TILLER_TOOL_NARRATION_EFFORT || 'high';
const ARGS_CHARS = 1200;
const OUTPUT_CHARS = 1600;
const BATCH = 12;
const CACHE_CAP = 3000;
const PHRASE_CHARS = 140;

const SYSTEM = [
  'You turn raw agent tool activity into short plain-language status lines for a phone chat UI, like the activity lines in ChatGPT or Claude.',
  'For every input item answer with two phrases in the user\'s interface language (English unless the tool text is clearly in another language):',
  '"doing": present participle, what the step is doing, at most 9 words, e.g. "Searching the web for dot orb designs", "Reading the realtime server code", "Running the test suite".',
  '"done": the gist of the result, at most 14 words, concrete, e.g. "Found 3 references, LiveKit and ElevenLabs among them", "Tests passed, 11 of 11", "Edited two functions in realtime.ts".',
  'If the result is empty or the step is still running, set "done" to "".',
  'Never quote file contents, secrets, tokens, long paths or JSON. Name files by basename only. No markdown.',
  'Reply with JSON only, shaped exactly {"items":[{"id":"...","doing":"...","done":"..."}]} using the given ids.',
].join(' ');

/** Server-side widening of the shared list: label shapes (`*_KEY=`, `passphrase`,
 * `pwd`, `auth`, `sig`, `*_KEY_ID`) and bare literals (JWT, Slack, Google, Basic,
 * AWS) the web patterns miss. Runs before clipping; everything past it goes to
 * an external narration lane. Mirror any change in web/src/lib/redact.ts. */
const LABELLED = /(\b[a-z0-9_-]*(?:api[_-]?key|secret|token|password|passwd|passphrase|credential|signature|(?<![a-z])(?:key|auth|sig|pwd)(?![a-z]))[a-z0-9_-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const LITERALS = [
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // bare JWT
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, // Google API key
  /\bA(?:KI|SI)A[A-Z0-9]{16}\b/g, // AWS access key id
];
export function redactNarration(text: string): string {
  let out = redactSecrets(text).replace(LABELLED, '$1[redacted]')
    // `Basic <base64>` without a header label: mixed case or digits, never a plain word.
    .replace(/\bBasic\s+(?=\S*[a-z])(?=\S*[A-Z0-9+\/=])[A-Za-z0-9+\/_-]{12,}={0,2}/g, 'Basic [redacted]');
  for (const pattern of LITERALS) out = out.replace(pattern, '[redacted]');
  return out;
}

function clip(value: unknown, max: number): string {
  const text = redactNarration(typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value));
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
function phrase(value: unknown): string {
  return typeof value === 'string' ? redactNarration(value).replace(/\s+/g, ' ').trim().slice(0, PHRASE_CHARS) : '';
}

/** Cache key: the narration depends only on what the model saw. */
export function narrationKey(item: NarrationInput): string {
  return createHash('sha256').update(JSON.stringify([item.type, item.tool ?? '', clip(item.args, ARGS_CHARS), clip(item.output, OUTPUT_CHARS), item.status ?? ''])).digest('hex').slice(0, 32);
}

/** Short aliases in the prompt (n1, n2, …): long hex item ids were paraphrased by the model and every row dropped. */
export function aliasOf(index: number): string { return 'n' + (index + 1); }

export function narrationPrompt(items: NarrationInput[]): { role: string; content: string }[] {
  const rows = items.map((item, index) => ({ id: aliasOf(index), type: item.type, tool: item.tool, args: clip(item.args, ARGS_CHARS), output: clip(item.output, OUTPUT_CHARS), status: item.status ?? 'completed' }));
  return [{ role: 'system', content: SYSTEM }, { role: 'user', content: JSON.stringify(rows) }];
}

/** Tolerant of fences and chatter around the JSON object. */
export function parseNarration(text: string, ids: string[]): Record<string, Narration> {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return {};
  let parsed: any;
  try { parsed = JSON.parse(text.slice(start, end + 1)); } catch { return {}; }
  const out: Record<string, Narration> = {};
  const wanted = new Set(ids);
  for (const row of Array.isArray(parsed?.items) ? parsed.items : []) {
    if (!row || typeof row.id !== 'string' || !wanted.has(row.id)) continue;
    const doing = phrase(row.doing);
    if (!doing) continue;
    out[row.id] = { doing, done: phrase(row.done) };
  }
  return out;
}

export class ToolNarrator {
  private requests = 0;
  private cache = new Map<string, Narration>();
  private inflight = new Map<string, Promise<Narration | null>>();
  constructor(private base: string, private fetcher: typeof fetch = fetch, private model = NARRATION_MODEL, private effort = NARRATION_EFFORT) {}

  private remember(key: string, value: Narration) {
    this.cache.delete(key); this.cache.set(key, value);
    if (this.cache.size > CACHE_CAP) { const oldest = this.cache.keys().next().value; if (oldest) this.cache.delete(oldest); }
  }

  /** Narrate a batch; cached and in-flight items are not sent twice. */
  async narrate(items: NarrationInput[]): Promise<Record<string, Narration>> {
    const result: Record<string, Narration> = {};
    const pending: { item: NarrationInput; key: string }[] = [];
    const waits: Promise<void>[] = [];
    for (const item of items.slice(0, BATCH)) {
      const key = narrationKey(item);
      const hit = this.cache.get(key);
      if (hit) { result[item.id] = hit; continue; }
      const running = this.inflight.get(key);
      if (running) { waits.push(running.then(value => { if (value) result[item.id] = value; })); continue; }
      pending.push({ item, key });
    }
    if (pending.length) {
      const batch = this.request(pending.map(p => p.item));
      for (const { item, key } of pending) {
        const one = batch.then(map => map[item.id] ?? null).finally(() => this.inflight.delete(key));
        this.inflight.set(key, one);
        waits.push(one.then(value => { if (value) { this.remember(key, value); result[item.id] = value; } }));
      }
    }
    await Promise.all(waits);
    return result;
  }

  private async request(items: NarrationInput[]): Promise<Record<string, Narration>> {
    if (this.requests >= 2) return {};
    this.requests++;
    try {
      const response = await this.fetcher(this.base.replace(/\/$/, '') + '/v1/chat/completions', {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(60_000),
        // Reasoning tokens count against the completion budget on these lanes: a
        // tight cap made a 12-item batch come back empty (2026-09-19).
        body: JSON.stringify({ model: this.model, reasoning_effort: this.effort, max_tokens: 1200 + 220 * items.length, stream: false, messages: narrationPrompt(items) }),
      });
      if (!response.ok) return {};
      const body: any = await response.json().catch(() => null);
      const text = body?.choices?.[0]?.message?.content;
      const byAlias = typeof text === 'string' ? parseNarration(text, items.map((_, index) => aliasOf(index))) : {};
      const parsed: Record<string, Narration> = {};
      items.forEach((item, index) => { const row = byAlias[aliasOf(index)]; if (row) parsed[item.id] = row; });
      // Counts only, never tool text: enough to see a lane returning nothing.
      if (Object.keys(parsed).length < items.length) console.log(`[narrate] ${Object.keys(parsed).length}/${items.length} items narrated (finish=${body?.choices?.[0]?.finish_reason ?? 'n/a'}, tokens=${body?.usage?.completion_tokens ?? 'n/a'})`);
      return parsed;
    } catch { return {}; } finally { this.requests--; }
  }
}

/** Request validation for the route: bounded count and field sizes, ids client-chosen but sane. */
export function narrationInputs(body: unknown): NarrationInput[] | null {
  const rows = (body as any)?.items;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > BATCH) return null;
  const out: NarrationInput[] = [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !/^[A-Za-z0-9_:./-]{1,160}$/.test(row.id) || typeof row.type !== 'string' || row.type.length > 40) return null;
    const text = (value: unknown, max: number) => value == null ? undefined : clip(value, max);
    out.push({ id: row.id, type: row.type, tool: typeof row.tool === 'string' ? row.tool.slice(0, 80) : undefined, args: text(row.args, ARGS_CHARS), output: text(row.output, OUTPUT_CHARS), status: typeof row.status === 'string' ? row.status.slice(0, 20) : undefined });
  }
  return out;
}
