import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { HttpError } from "./httpError.js";

/** Bounded retry window. A lost HTTP acknowledgement must not start a second run.
 * Failures whose outcome is unknown are retained too (an upstream timeout may
 * have started the turn); a RejectedBeforeSubmit never is. */
type Durable = { hash: string; value?: any; error?: string; at?: number };

/**
 * The engine refused before anything reached it: validation, a busy thread, a
 * handoff in progress, an attachment upload that failed. Nothing ran, so the
 * ledger forgets the message id instead of replaying the refusal. The native
 * app resends under the same id (SendRetry), so a remembered "retry shortly"
 * was replayed for a week, and a resend on another model was refused as
 * "already used for different content".
 *
 * Defaults to 409 busy (retrying can work); pass 400 invalid for input that
 * can never succeed, 503 unavailable for a dependency that is down.
 */
export class RejectedBeforeSubmit extends HttpError {
  constructor(message: string, options: { status?: number; code?: string; retryable?: boolean } = {}) {
    super(options.status ?? 409, options.code ?? "busy", options.retryable ?? true, message);
    this.name = "RejectedBeforeSubmit";
  }
}

/** Only connection establishment failures prove no request reached the engine. */
export function isDefinitelyBeforeSubmit(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    const failure = error as { code?: string; cause?: unknown };
    if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(failure.code ?? '')) return true;
    error = failure.cause;
  }
  return false;
}

const OUTCOME_UNKNOWN = "Submission outcome unknown after restart. Check the conversation before sending a new message.";

/** Client ids are opaque but bounded: they become ledger keys on disk. */
export const MAX_CLIENT_ID_LENGTH = 128;
/** Retention: enough to cover any realistic retry, small enough to load at boot. */
export const LEDGER_MAX_ENTRIES = 2000;
export const LEDGER_ERROR_MAX_AGE_MS = 15 * 60_000;
export const LEDGER_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export class TurnSubmissions {
  private entries = new Map<string, { hash: string; result: Promise<any> }>();
  private durable: Record<string, Durable> = {};
  constructor(private file?: string, private now: () => number = Date.now) {
    if (file) this.durable = this.load(file);
  }
  /** A corrupt ledger must never take the helm down with it: keep the bad file
   * aside for inspection and start empty (an empty ledger only weakens dedupe). */
  private load(file: string): Record<string, Durable> {
    let raw: string;
    try { raw = readFileSync(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[turns] ledger unreadable, starting empty: ${(error as Error).message}`);
      return {};
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      const loadedAt = this.now();
      for (const row of Object.values(parsed as Record<string, Durable>)) if (row && typeof row.at !== "number") row.at = loadedAt;
      return parsed;
    } catch (error) {
      const aside = `${file}.corrupt-${this.now()}`;
      try { renameSync(file, aside); } catch { /* keep going without it */ }
      console.error(`[turns] ledger corrupt (${(error as Error).message}); moved to ${aside}, starting empty`);
      return {};
    }
  }
  private prune(): void {
    const now = this.now();
    for (const [key, row] of Object.entries(this.durable)) {
      const age = row.error && row.error !== OUTCOME_UNKNOWN ? LEDGER_ERROR_MAX_AGE_MS : LEDGER_MAX_AGE_MS;
      if ((row.at ?? 0) < now - age && !this.entries.has(key)) delete this.durable[key];
    }
    const keys = Object.keys(this.durable);
    if (keys.length > LEDGER_MAX_ENTRIES) {
      const settled = keys.filter((key) => !this.entries.has(key)).sort((a, b) => (this.durable[a].at ?? 0) - (this.durable[b].at ?? 0));
      for (const key of settled.slice(0, keys.length - LEDGER_MAX_ENTRIES)) delete this.durable[key];
    }
  }
  private save() {
    if (!this.file) return;
    this.prune();
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify(this.durable), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }
  /** After the submit has run, a disk error must not change its outcome (or
   * escape as an unhandled rejection, which takes the process down); the row
   * stays in memory and the next save retries it. */
  private saveSettled(): void {
    try { this.save(); }
    catch (error) { console.error(`[turns] ledger not saved: ${(error as Error).message}`); }
  }
  run(method: string, params: any, submit: () => Promise<any>): Promise<any> {
    const id = params?.clientUserMessageId;
    if (method !== "turn/start" || typeof id !== "string" || !id || typeof params?.threadId !== "string") return submit();
    if (id.length > MAX_CLIENT_ID_LENGTH) return Promise.reject(new HttpError(400, "invalid", false, `clientUserMessageId must be at most ${MAX_CLIENT_ID_LENGTH} characters.`));
    if (params.threadId.length > 256) return Promise.reject(new HttpError(400, "invalid", false, "Invalid thread id."));
    const key = JSON.stringify([params.threadId, id]);
    const hash = createHash("sha256").update(JSON.stringify(params)).digest("hex");
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.hash !== hash) return Promise.reject(new Error("This message ID was already used for different content."));
      return existing.result;
    }
    this.prune();
    const saved = this.durable[key];
    if (saved) {
      if (saved.hash !== hash) return Promise.reject(new Error("This message ID was already used for different content."));
      return saved.error ? Promise.reject(new Error(saved.error)) : Promise.resolve(saved.value);
    }
    // The marker reaches disk before the submit is even queued: a crash in
    // between is uncertain, never permission to rerun. A marker that cannot
    // be written means nothing is sent, and nothing is remembered.
    const at = this.now();
    this.durable[key] = { hash, at, error: OUTCOME_UNKNOWN };
    try {
      this.save();
    } catch (error) {
      delete this.durable[key];
      console.error(`[turns] ledger not writable, message refused: ${(error as Error).message}`);
      return Promise.reject(new HttpError(503, "unavailable", true, "The helm could not record this message, so it was not sent. Retry shortly."));
    }
    const result = Promise.resolve().then(submit).then(value => {
      this.durable[key] = { hash, at, value }; this.saveSettled(); return value;
    }, error => {
      // Only an unknown outcome is worth remembering; a refusal before the
      // submit leaves the id free for the client's resend.
      if (error instanceof RejectedBeforeSubmit || isDefinitelyBeforeSubmit(error)) delete this.durable[key];
      else this.durable[key] = { hash, at, error: String(error?.message || error) };
      this.saveSettled();
      throw error;
    });
    this.entries.set(key, { hash, result });
    // Settled results live on disk; only active submissions need their Promise.
    result.then(() => this.entries.delete(key), () => this.entries.delete(key));
    return result;
  }
  /** Number of durable rows (tests and diagnostics). */
  get size(): number { return Object.keys(this.durable).length; }
}
