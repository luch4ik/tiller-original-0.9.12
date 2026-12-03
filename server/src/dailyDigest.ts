import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { isUpstreamCapacityError, type Alternative } from './modelFallback.js';

/**
 * The daily digest: once a day the phone re-listens to every call it recorded
 * that day (transcribed on the helm), collects the day's SMS, and hands both
 * here. The helm writes one reflection thread — notes per conversation,
 * what to remember, what to follow up — and raises a notification whose body
 * is the digest's own summary line. Reflection runs on the pinned reflection
 * route; when that route is dry it falls over to whatever answers a ping.
 */
export type DigestCall = { callId?: string; contact: string; file: string; startedAt?: number; durationMs?: number; transcript: string };
export type DigestSms = { at: number; direction: 'in' | 'out'; address: string; name?: string; body: string };
export type DigestInput = { day: string; tz?: string; calls: DigestCall[]; sms: DigestSms[]; note?: string };
export type DigestRow = {
  id: string; day: string; ts: number; status: 'running' | 'completed' | 'failed';
  threadId: string | null; model: string | null; summary: string; error?: string;
  calls: number; sms: number; callIds: string[];
  requestKey?:string;
};

export const DIGEST_LIMITS = Object.freeze({ calls: 60, sms: 500, transcriptChars: 60_000, smsChars: 2_000, promptChars: 400_000 });

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(CONTROL, '').slice(0, max) : '';
}

/** Shape check with caps; everything else is a 400. */
export function validateDigestInput(body: unknown): DigestInput {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.day !== 'string' || !DAY.test(b.day)) throw new Error('Expected day as YYYY-MM-DD.');
  const callsIn = Array.isArray(b.calls) ? b.calls : [];
  const smsIn = Array.isArray(b.sms) ? b.sms : [];
  if (callsIn.length > DIGEST_LIMITS.calls) throw new Error(`At most ${DIGEST_LIMITS.calls} calls per digest.`);
  if (smsIn.length > DIGEST_LIMITS.sms) throw new Error(`At most ${DIGEST_LIMITS.sms} SMS per digest.`);
  const calls: DigestCall[] = callsIn.map((c: any) => ({
    ...(typeof c?.callId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(c.callId) ? { callId: c.callId } : {}),
    contact: text(c?.contact, 120) || 'unknown',
    file: text(c?.file, 200),
    ...(Number.isFinite(c?.startedAt) ? { startedAt: Number(c.startedAt) } : {}),
    ...(Number.isFinite(c?.durationMs) ? { durationMs: Number(c.durationMs) } : {}),
    transcript: text(c?.transcript, DIGEST_LIMITS.transcriptChars),
  })).filter((c) => c.transcript.trim());
  const sms: DigestSms[] = smsIn.map((m: any) => ({
    at: Number.isFinite(m?.at) ? Number(m.at) : 0,
    direction: (m?.direction === 'out' ? 'out' : 'in') as DigestSms['direction'],
    address: text(m?.address, 64) || 'unknown',
    ...(text(m?.name, 120) ? { name: text(m?.name, 120) } : {}),
    body: text(m?.body, DIGEST_LIMITS.smsChars),
  })).filter((m) => m.body.trim());
  if (!calls.length && !sms.length) throw new Error('Nothing to digest: no transcripts and no SMS.');
  return { day: b.day, ...(typeof b.tz === 'string' ? { tz: b.tz.slice(0, 64) } : {}), calls, sms, ...(text(b.note, 2000) ? { note: text(b.note, 2000) } : {}) };
}

const DIGEST_INSTRUCTIONS = `Daily digest · DAY

You are my end-of-day reviewer. Below are machine transcripts of every phone call I recorded today
(noisy, speaker labels may be missing) and the SMS I exchanged today, grouped by contact.
Work from this material alone; do not run tools. Answer in the language most of the conversations are in.

Write, in this order:
1. **Per conversation** — for each contact: what it was about in 2–3 lines, the facts (numbers, dates, names, prices, addresses), what was agreed, what was left open. Merge a contact's calls and SMS into one entry.
2. **Reflection** — what went well today, where I was unclear or gave away too much, patterns across conversations, anything that needs care.
3. **Follow-ups** — every commitment or open loop as a checklist: who owes what, by when, and a suggested moment to act (tomorrow morning, before Friday…). Mark the ones that are mine.
4. **Tomorrow** — the three things that matter most, one line each.

Finish with one line that starts exactly with "SUMMARY:" — at most 280 characters, plain text, no markdown — the whole day in a sentence or two. It becomes the notification I see.

`;

/** Clock times as the phone lived them: in the timezone it sent, when the
 * runtime knows that zone; otherwise UTC, marked as such. */
function clockIn(tz: string | undefined): { format: (date: Date) => string; zone: string | null } {
  if (tz) {
    try {
      const local = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      return { format: (date) => local.format(date), zone: tz };
    } catch { /* an unknown zone falls back to UTC */ }
  }
  return { format: (date) => date.toISOString().slice(11, 16) + 'Z', zone: null };
}

export function buildDigestPrompt(input: DigestInput): string {
  const byContact = new Map<string, { calls: DigestCall[]; sms: DigestSms[] }>();
  const bucket = (key: string) => byContact.get(key) ?? byContact.set(key, { calls: [], sms: [] }).get(key)!;
  for (const c of input.calls) bucket(c.contact).calls.push(c);
  for (const m of input.sms) bucket(m.name || m.address).sms.push(m);
  // UTC stamps on an evening call read as the wrong time of day to the model.
  const clock = clockIn(input.tz);
  const when = (ts?: number) => ts ? clock.format(new Date(ts < 1e12 ? ts * 1000 : ts)) : '';
  const dur = (ms?: number) => ms ? ` · ${Math.round(ms / 60000)} min` : '';
  const sections: string[] = [];
  for (const [who, { calls, sms }] of byContact) {
    const parts = [`### ${who}`];
    for (const c of calls) parts.push(`CALL ${when(c.startedAt)}${dur(c.durationMs)} (${c.file || 'recording'}):\n${c.transcript.trim()}`);
    if (sms.length) parts.push('SMS:\n' + sms.sort((a, b) => a.at - b.at).map((m) => `[${when(m.at)}] ${m.direction === 'out' ? 'me → them' : 'them → me'}: ${m.body.trim()}`).join('\n'));
    sections.push(parts.join('\n\n'));
  }
  const head = DIGEST_INSTRUCTIONS.replace('DAY', input.day) + (input.note ? `Note from me: ${input.note}\n\n` : '')
    + `Today: ${input.calls.length} call${input.calls.length === 1 ? '' : 's'}, ${input.sms.length} SMS.`
    + (clock.zone ? ` Times are local (${clock.zone}).` : '') + `\n\n--- MATERIAL ---\n\n`;
  const body = sections.join('\n\n');
  const room = DIGEST_LIMITS.promptChars - head.length;
  return head + (body.length > room ? body.slice(0, room) + '\n\n[material truncated for length]' : body);
}

/** The SUMMARY: line the prompt asks for, else the first sentences of the reply. */
export function summaryOf(reply: string): string {
  const line = reply.split('\n').map((l) => l.trim()).reverse().find((l) => /^\**SUMMARY:\**/i.test(l));
  const picked = line ? line.replace(/^\**SUMMARY:\**\s*/i, '').replace(/\*+/g, '').trim() : reply.replace(/[#*_`>]/g, '').trim();
  return picked.length > 280 ? picked.slice(0, 277).trimEnd() + '…' : picked;
}

const CAP = 120;
export function digestRequestKey(input:DigestInput):string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
export class DigestStore {
  private rows: DigestRow[];
  constructor(private file: string) {
    this.rows = (() => {
      try { const parsed = JSON.parse(readFileSync(file, 'utf8')); if (Array.isArray(parsed)) return parsed.slice(-CAP); } catch { /* first run */ }
      return [];
    })();
    // No background promise survives a restart. Expose an actionable failure,
    // never leave a receipt permanently running.
    let recovered=false;
    for(const row of this.rows) if(row.status==='running') {row.status='failed';row.error='Server restarted; resubmit the saved digest.';recovered=true;}
    if(recovered)this.save();
  }
  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file + '.tmp', JSON.stringify(this.rows), { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
  }
  list(): DigestRow[] { return [...this.rows].reverse(); }
  get(id: string): DigestRow | undefined { return this.rows.find((r) => r.id === id); }
  findRequest(key:string):DigestRow|undefined { return [...this.rows].reverse().find(row=>row.requestKey===key && row.status!=='failed'); }
  record(row: Omit<DigestRow, 'id' | 'ts'>): DigestRow {
    const full: DigestRow = { id: randomUUID(), ts: Date.now(), ...row };
    this.rows.push(full);
    if (this.rows.length > CAP) this.rows.splice(0, this.rows.length - CAP);
    this.save();
    return full;
  }
  update(id: string, patch: Partial<DigestRow>): DigestRow | undefined {
    const row = this.rows.find((r) => r.id === id);
    if (!row) return undefined;
    Object.assign(row, patch);
    this.save();
    return row;
  }
}

export type DigestDeps = {
  /** The reflection route as a hermes model id (`tiller-proxy::<model>`), or null when none is configured. */
  reflectModel: string | null;
  startThread: (model: string) => Promise<string>;
  startTurn: (threadId: string, text: string, model?: string) => Promise<void>;
  /** Resolves on the thread's next turn/completed. Subscribes when called; `signal` drops the subscription. */
  waitForTurn: (threadId: string, timeoutMs: number, signal?: AbortSignal) => Promise<{ status: string; error?: string }>;
  replyText: (threadId: string) => Promise<string>;
  alternatives: (failedModel: string) => Promise<Alternative[]>;
  attachCall: (callId: string, threadId: string) => void;
  notify: (payload: { title: string; body: string; tag: string; threadId?: string }) => void;
  log?: (line: string) => void;
};

export const DIGEST_TURN_TIMEOUT_MS = 6 * 60_000;

/** Runs the whole digest; the caller has already recorded the row as `running`. */
export async function runDailyDigest(store: DigestStore, row: DigestRow, input: DigestInput, deps: DigestDeps): Promise<DigestRow> {
  const log = deps.log ?? (() => {});
  const prompt = buildDigestPrompt(input);
  const fail = (error: string): DigestRow => {
    const failed = store.update(row.id, { status: 'failed', error, summary: '' }) ?? row;
    deps.notify({ title: `Daily digest ${input.day} failed`, body: error.slice(0, 240), tag: 'tiller-daily-digest' });
    log(`[digest] ${input.day} failed: ${error}`);
    return failed;
  };
  if (!deps.reflectModel) return fail('No reflection model is configured on this helm.');
  let threadId: string;
  try { threadId = await deps.startThread(deps.reflectModel); }
  catch (err) { return fail(`Could not open the digest thread: ${(err as Error).message}`); }
  store.update(row.id, { threadId });

  const attempt = async (model?: string): Promise<{ status: string; error?: string }> => {
    // Listen before submitting: a submit the gateway refuses settles the turn
    // inside startTurn, and a waiter that subscribed afterwards sat out the
    // full timeout before trying the next route.
    const abandon = new AbortController();
    const settled = deps.waitForTurn(threadId, DIGEST_TURN_TIMEOUT_MS, abandon.signal);
    try { await deps.startTurn(threadId, prompt, model); }
    catch (err) { abandon.abort(); return { status: 'failed', error: (err as Error).message }; }
    return settled;
  };
  let model: string = deps.reflectModel;
  let outcome = await attempt();
  if (outcome.status !== 'completed' && outcome.error && isUpstreamCapacityError(outcome.error)) {
    const alternatives = await deps.alternatives(model).catch(() => [] as Alternative[]);
    log(`[digest] ${model} failed (${outcome.error}); alternatives: ${alternatives.map((a) => a.model).join(', ') || 'none'}`);
    for (const alt of alternatives) {
      outcome = await attempt(alt.model);
      if (outcome.status === 'completed') { model = alt.model; break; }
    }
  }
  if (outcome.status !== 'completed') return fail(outcome.error ?? `digest turn ${outcome.status}`);

  let reply = '';
  try { reply = await deps.replyText(threadId); } catch { /* summary falls back below */ }
  const summary = summaryOf(reply) || `Digest for ${input.day} is ready (${input.calls.length} calls, ${input.sms.length} SMS).`;
  for (const callId of row.callIds) { try { deps.attachCall(callId, threadId); } catch { /* history row may be gone */ } }
  const done = store.update(row.id, { status: 'completed', model, summary }) ?? row;
  deps.notify({ title: `Daily digest · ${input.day}`, body: summary, tag: 'tiller-daily-digest', threadId });
  log(`[digest] ${input.day} completed on ${model}: ${input.calls.length} calls, ${input.sms.length} sms`);
  return done;
}
