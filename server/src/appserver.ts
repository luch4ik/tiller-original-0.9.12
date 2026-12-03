/**
 * Bridge to `codex app-server`.
 *
 * Codex speaks JSON-RPC 2.0 over newline-delimited stdio. We deliberately use
 * stdio rather than `--listen ws://`: the websocket listener rejects any request
 * carrying an `Origin` header (403) and only accepts its bearer token via a
 * header, neither of which a browser can satisfy. Owning the process here means
 * the browser never talks to codex directly — it talks to us.
 *
 * Codex also makes requests of *us* (server requests). Every one of them parks
 * a turn until it is answered, so each family is routed somewhere a human can
 * answer it, or answered at once — never left waiting with no UI:
 *
 * - approvals (`item/commandExecution|fileChange|permissions/requestApproval`,
 *   `mcpServer/elicitation/request`, legacy `execCommandApproval` /
 *   `applyPatchApproval`) → the approval dock; `resolveApproval` turns the
 *   dock's verdict into the response shape each family expects;
 * - `item/tool/requestUserInput` → the clarify dock, one entry per question;
 * - requests Tiller cannot serve (dynamic tools, external ChatGPT tokens,
 *   attestation, anything unknown) → answered immediately.
 *
 * Protocol reference: server/codex-schema/<version>/ (codex app-server
 * generate-json-schema), checked by tools/codex-schema-check.sh.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { childEnv } from './childEnv.js';
import { HttpError } from './httpError.js';

export type Notification = { method: string; params: unknown };

/** A request codex made of *us* — an approval prompt awaiting a human. */
export type PendingApproval = {
  id: number;
  method: string;
  params: unknown;
  receivedAt: string;
};

/**
 * One question of codex's `item/tool/requestUserInput`, in the shape of the
 * clarify dock (Hermes' clarify tool, Claude's AskUserQuestion). A request can
 * carry several questions; codex gets one answer once all are answered.
 */
export type PendingClarify = {
  id: number;
  threadId: string | null;
  question: string;
  /** Offered option labels; null means free text only. */
  choices: string[] | null;
  multiSelect: boolean;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
};

type WireId = number | string;

type QuestionGroup = {
  wireId: WireId;
  threadId: string | null;
  /** dock id → the codex question behind it. */
  questions: Map<number, { questionId: string; options: string[]; clarify: PendingClarify }>;
  /** Codex's response shape: question id → `{ answers }`. */
  answers: Record<string, { answers: string[] }>;
  timer: ReturnType<typeof setTimeout> | null;
};

const CLIENT_INFO = { name: 'tiller', title: 'Tiller', version: '0.1.0' };

/** Clarify ids live clear of Claude (1M approvals, 9M clarifies), Hermes (7M,
 * 8M) and laptop (negative) ranges; codex's own request ids count up from 0. */
const CLARIFY_BASE = 6_000_000;
/** Local ids for a server request whose wire id is a string (codex sends integers today). */
const STRING_ID_BASE = 5_000_000;
/** A non-blocking `requestUserInput` auto-resolves the way codex's TUI does it:
 * 60 s hidden grace plus a 60 s visible countdown. */
export const NON_BLOCKING_QUESTION_MS = 120_000;

/** Server requests a human answers through the approval dock. */
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
  'execCommandApproval',
  'applyPatchApproval',
]);

type Verdict = 'once' | 'session' | 'deny' | 'cancel';

/** Both decision vocabularies the clients speak (protocol.ts decisionFor), plus codex's own. */
const VERDICTS: Record<string, Verdict> = {
  accept: 'once',
  approved: 'once',
  acceptForSession: 'session',
  approvedForSession: 'session',
  approved_for_session: 'session',
  decline: 'deny',
  denied: 'deny',
  cancel: 'cancel',
  abort: 'cancel',
};

const V2_DECISION: Record<Verdict, string> = { once: 'accept', session: 'acceptForSession', deny: 'decline', cancel: 'cancel' };
/** Legacy `ReviewDecision` is snake_case, and a denial carries its reason:
 * neither `approvedForSession` nor a bare `denied` parses. */
const LEGACY_DECISION: Record<Verdict, unknown> = {
  once: 'approved',
  session: 'approved_for_session',
  deny: { denied: { rejection: 'rejected by user' } },
  cancel: 'abort',
};

const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};

/** Accepting a form elicitation fills only what the schema itself defaults. */
function formDefaults(schema: unknown): Record<string, unknown> {
  const properties = record(record(schema).properties);
  const content: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(properties)) {
    const fallback = record(field).default;
    if (fallback !== undefined) content[key] = fallback;
  }
  return content;
}

/**
 * `mcpServer/elicitation/request` answers with `{ action, content, _meta }`,
 * not `{ decision }` — codex reads an unparseable reply as **decline**, so an
 * "Allow" from the dock used to refuse the MCP tool call. Codex's own MCP
 * tool-call approvals ride this request (`_meta.codex_approval_kind:
 * "mcp_tool_call"`); "for the session" is `_meta.persist: "session"` when the
 * request offers it.
 */
function elicitationResponse(
  params: Record<string, any>,
  verdict: Verdict | undefined,
  content?: Record<string, unknown>,
): Record<string, unknown> {
  if (verdict === 'deny') return { action: 'decline', content: null };
  if (verdict !== 'once' && verdict !== 'session') return { action: 'cancel', content: null };
  const persist = record(params._meta).persist;
  const offersSession = persist === 'session' || (Array.isArray(persist) && persist.includes('session'));
  return {
    action: 'accept',
    // A client with a form sends what the owner filled in; otherwise the schema's own defaults.
    content: params.mode === 'url' ? null : content ?? formDefaults(params.requestedSchema),
    ...(verdict === 'session' && offersSession ? { _meta: { persist: 'session' } } : {}),
  };
}

/** The requested profile is what gets granted; codex intersects it with the request again. */
function grantedPermissions(requested: unknown): Record<string, unknown> {
  const profile = record(requested);
  return {
    ...(profile.network != null ? { network: profile.network } : {}),
    ...(profile.fileSystem != null ? { fileSystem: profile.fileSystem } : {}),
  };
}

/**
 * The JSON-RPC result for a parked approval, from the dock's decision string.
 * Each request family has its own response type; see the module comment.
 */
export function approvalResponse(
  method: string,
  params: unknown,
  decision: string,
  content?: Record<string, unknown>,
): Record<string, unknown> {
  const verdict = Object.hasOwn(VERDICTS, decision) ? VERDICTS[decision] : undefined;
  const p = record(params);
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: verdict ? V2_DECISION[verdict] : decision };
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: verdict ? LEGACY_DECISION[verdict] : decision };
    case 'item/permissions/requestApproval':
      return verdict === 'once' || verdict === 'session'
        ? { permissions: grantedPermissions(p.permissions), scope: verdict === 'session' ? 'session' : 'turn' }
        : { permissions: {}, scope: 'turn' };
    case 'mcpServer/elicitation/request':
      return elicitationResponse(p, verdict, content);
    default:
      return { decision };
  }
}

/**
 * One dock answer in the shape codex's own TUI submits: the chosen option's
 * label, otherwise the text as a note (`user_note: …`).
 */
export function userInputAnswers(options: string[], text: string): string[] {
  const wanted = text.trim().toLowerCase();
  const picked = options.find((label) => label.trim().toLowerCase() === wanted);
  return picked ? [picked] : [`user_note: ${text.trim()}`];
}

function questionText(question: Record<string, any>): string {
  const header = typeof question.header === 'string' ? question.header.trim() : '';
  const body = typeof question.question === 'string' ? question.question.trim() : '';
  if (header && body && !body.toLowerCase().includes(header.toLowerCase())) return `${header}: ${body}`;
  return body || header || 'Codex has a question.';
}

/** Codex's JSON-RPC error, answered with the status a client can act on. */
export function codexError(error: { code?: number; message?: string }): HttpError {
  const message = String(error?.message ?? 'Codex returned an error.');
  if (/\bthread\b.*\bnot (?:found|loaded)\b|\bno (?:such )?thread\b|\bunknown thread\b/i.test(message)) {
    return new HttpError(404, 'not_found', false, message);
  }
  // Invalid request, unknown method, invalid params: the call itself is wrong.
  if (error?.code === -32600 || error?.code === -32601 || error?.code === -32602) {
    return new HttpError(400, 'invalid', false, message);
  }
  return new HttpError(502, 'upstream_error', false, message);
}

export class AppServer extends EventEmitter {
  static readonly RESPAWN_COOLDOWN_MS = 5_000;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private ready: Promise<void> | null = null;
  /** Last exit/spawn failure; a broken codex must not be respawned once per request. */
  private failedAt = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly approvals = new Map<number, PendingApproval>();
  /** Local approval id → the id codex expects the reply under, when they differ. */
  private readonly wireIds = new Map<number, WireId>();
  private nextStringId = STRING_ID_BASE;
  /** Codex wire id → its question group; dock id → the same group. */
  private readonly questionGroups = new Map<WireId, QuestionGroup>();
  private readonly clarifies = new Map<number, QuestionGroup>();
  private nextClarifyId = CLARIFY_BASE;
  private readonly questionTimeoutMs: number;

  constructor(
    private readonly requestTimeoutMs = 120_000,
    private readonly command = 'codex',
    private readonly args = ['app-server'],
    options: { questionTimeoutMs?: number } = {},
  ) {
    super();
    this.questionTimeoutMs = options.questionTimeoutMs ?? NON_BLOCKING_QUESTION_MS;
  }

  /** Spawn codex and complete the initialize/initialized handshake exactly once. */
  private ensureStarted(): Promise<void> {
    if (this.ready) return this.ready;
    if (Date.now() - this.failedAt < AppServer.RESPAWN_COOLDOWN_MS) {
      return Promise.reject(new HttpError(503, 'unavailable', true, 'codex app-server exited a moment ago; retrying shortly'));
    }

    this.ready = (async () => {
      // Codex runs tools for the owner: it must not inherit the helm's secrets.
      const proc = spawn(this.command, this.args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv() });
      this.proc = proc;
      // A launcher can exit between spawn and initialize. Pipe errors are
      // emitted asynchronously, so try/catch around stdin.write is not enough.
      proc.stdin.on('error', (error) => {
        if (this.proc !== proc) return;
        for (const pending of this.pending.values()) pending.reject(error);
        this.dispose();
      });

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => this.onStdout(chunk));

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        this.emit('log', chunk.trimEnd());
      });

      proc.on('error', (error) => {
        if (this.proc !== proc) return;
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
        this.proc = null;
        this.ready = null;
      });
      proc.on('exit', (code) => {
        if (this.proc === proc) this.onExit(code);
      });

      await this.call('initialize', { clientInfo: CLIENT_INFO, capabilities: null });
      this.write({ method: 'initialized' });
    })().catch((error) => {
      this.dispose();
      this.ready = null;
      this.failedAt = Date.now();
      throw error;
    });

    return this.ready;
  }

  private onExit(code: number | null): void {
    this.failedAt = Date.now();
    // A request in flight when codex died may or may not have run.
    const failure = new HttpError(502, 'upstream_exited', false, `codex app-server exited (code ${code ?? 'null'})`);
    for (const p of this.pending.values()) p.reject(failure);
    this.pending.clear();
    this.approvals.clear();
    this.wireIds.clear();
    this.abandonQuestions();
    this.proc = null;
    this.ready = null;
    this.buffer = '';
    this.emit('exit', code);
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let msg: {
      id?: WireId | null;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code: number; message: string };
    };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // Reply to a request we made.
    if (typeof msg.id === 'number' && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(codexError(msg.error));
      else p.resolve(msg.result);
      return;
    }

    // A request codex is making of us. Every one parks a turn until answered.
    if ((typeof msg.id === 'number' || typeof msg.id === 'string') && msg.method) {
      this.onServerRequest(msg.id, msg.method, msg.params ?? null);
      return;
    }

    if (msg.method) {
      // Codex settled a request without us (turn interrupted or finished,
      // another client answered): the dock entry must go, or it lingers.
      if (msg.method === 'serverRequest/resolved') this.forgetServerRequest(record(msg.params).requestId);
      this.emit('notification', { method: msg.method, params: msg.params ?? null });
    }
  }

  private onServerRequest(wireId: WireId, method: string, params: unknown): void {
    if (method === 'item/tool/requestUserInput') {
      this.parkQuestions(wireId, record(params));
      return;
    }
    if (APPROVAL_METHODS.has(method) || method.endsWith('/requestApproval')) {
      const id = typeof wireId === 'number' ? wireId : this.nextStringId++;
      if (id !== wireId) this.wireIds.set(id, wireId);
      const approval: PendingApproval = { id, method, params, receivedAt: new Date().toISOString() };
      this.approvals.set(id, approval);
      this.emit('notification', { method: 'tiller/approvalRequested', params: approval });
      return;
    }
    if (method === 'item/tool/call') {
      // Dynamic tools exist only when a client registers them; Tiller never does.
      this.replySafely(wireId, {
        result: {
          contentItems: [{ type: 'inputText', text: 'This client (Tiller) provides no dynamic tools; the call was not run.' }],
          success: false,
        },
      });
      return;
    }
    // External ChatGPT tokens, attestation, experimental extras, anything a
    // newer codex adds: unanswerable here, so refuse at once instead of hanging.
    this.emit('log', `server request ${method} is not handled by Tiller; refused`);
    this.replySafely(wireId, { error: { code: -32601, message: `Tiller does not handle ${method}.` } });
  }

  private parkQuestions(wireId: WireId, params: Record<string, any>): void {
    const asked = (Array.isArray(params.questions) ? params.questions : [])
      .map(record)
      .filter((question) => typeof question.id === 'string' && question.id !== '');
    if (!asked.length) {
      // Nothing a human could answer: an empty answer lets the tool fail honestly.
      this.replySafely(wireId, { result: { answers: {} } });
      return;
    }
    const group: QuestionGroup = {
      wireId,
      threadId: typeof params.threadId === 'string' && params.threadId ? params.threadId : null,
      questions: new Map(),
      answers: {},
      timer: null,
    };
    this.questionGroups.set(wireId, group);
    for (const question of asked) {
      const id = this.nextClarifyId++;
      const options: string[] = (Array.isArray(question.options) ? question.options : [])
        .map((option: unknown) => String(record(option).label ?? '').trim())
        .filter(Boolean);
      const clarify: PendingClarify = {
        id,
        threadId: group.threadId,
        question: questionText(question),
        choices: options.length ? options : null,
        multiSelect: false,
      };
      group.questions.set(id, { questionId: question.id, options, clarify });
      this.clarifies.set(id, group);
      this.emit('notification', { method: 'tiller/clarifyRequested', params: clarify });
    }
    if (params.isBlocking === false) {
      group.timer = setTimeout(() => this.finishQuestions(group, 'timeout'), this.questionTimeoutMs);
      group.timer.unref?.();
    }
  }

  /** Answer codex with whatever the group holds and clear its dock entries. */
  private finishQuestions(group: QuestionGroup, reason?: string): void {
    if (this.questionGroups.get(group.wireId) !== group) return;
    if (group.timer) clearTimeout(group.timer);
    this.questionGroups.delete(group.wireId);
    const open = [...group.questions.keys()].filter((id) => this.clarifies.get(id) === group);
    for (const id of open) this.clarifies.delete(id);
    this.replySafely(group.wireId, { result: { answers: group.answers } });
    for (const id of open) this.emit('notification', { method: 'tiller/clarifyResolved', params: { id, ...(reason ? { reason } : {}) } });
  }

  private abandonQuestions(): void {
    for (const group of this.questionGroups.values()) {
      if (group.timer) clearTimeout(group.timer);
      for (const id of group.questions.keys()) {
        if (this.clarifies.get(id) !== group) continue;
        this.clarifies.delete(id);
        this.emit('notification', { method: 'tiller/clarifyResolved', params: { id, reason: 'abandoned' } });
      }
    }
    this.questionGroups.clear();
    this.clarifies.clear();
  }

  private forgetServerRequest(requestId: unknown): void {
    if (typeof requestId !== 'number' && typeof requestId !== 'string') return;
    // Approvals are keyed by codex's integer id, or by a local stand-in for a string one.
    let local: number | null = null;
    for (const [id, wire] of this.wireIds) if (wire === requestId) local = id;
    if (local === null && typeof requestId === 'number' && !this.wireIds.has(requestId)) local = requestId;
    if (local !== null && this.approvals.delete(local)) {
      this.wireIds.delete(local);
      this.emit('notification', { method: 'tiller/approvalResolved', params: { id: local, reason: 'resolved' } });
    }
    const group = this.questionGroups.get(requestId);
    if (group) {
      if (group.timer) clearTimeout(group.timer);
      this.questionGroups.delete(requestId);
      for (const id of group.questions.keys()) {
        if (this.clarifies.get(id) !== group) continue;
        this.clarifies.delete(id);
        this.emit('notification', { method: 'tiller/clarifyResolved', params: { id, reason: 'resolved' } });
      }
    }
  }

  private reply(id: WireId, payload: { result: unknown } | { error: { code: number; message: string } }): void {
    this.write({ id, ...payload });
  }

  /** A reply from a stream or timer callback: with codex gone there is no one to
   * answer, and a throw there would take the whole helm down. Its exit settles the turn. */
  private replySafely(id: WireId, payload: { result: unknown } | { error: { code: number; message: string } }): void {
    try {
      this.reply(id, payload);
    } catch (err) {
      this.emit('log', `could not answer codex request ${String(id)}: ${(err as Error).message}`);
    }
  }

  private write(payload: Record<string, unknown>): void {
    if (!this.proc) throw new HttpError(503, 'unavailable', true, 'codex app-server is not running');
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  }

  private call(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(502, 'timeout', false, `Codex RPC ${method} timed out after ${this.requestTimeoutMs}ms; execution outcome is unknown. Reconcile the thread before retrying.`));
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try {
        this.write({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err as Error);
      }
    });
  }

  /** Issue a JSON-RPC request, starting codex on first use. */
  async rpc(method: string, params: unknown): Promise<unknown> {
    await this.ensureStarted();
    return this.call(method, params);
  }

  listApprovals(): PendingApproval[] {
    return [...this.approvals.values()];
  }

  /** Answer a parked approval with the dock's decision (either vocabulary);
   * `content` is a filled-in form for an MCP elicitation. */
  resolveApproval(id: number, decision: string, content?: Record<string, unknown>): void {
    const approval = this.approvals.get(id);
    if (!approval) throw new Error(`No pending approval ${id}`);
    const wireId = this.wireIds.get(id) ?? id;
    // Throws when codex is gone; the approval stays listed until its exit clears it.
    this.reply(wireId, { result: approvalResponse(approval.method, approval.params, decision, content) });
    this.approvals.delete(id);
    this.wireIds.delete(id);
    this.emit('notification', {
      method: 'tiller/approvalResolved',
      params: { id, decision },
    });
  }

  ownsClarify(id: number): boolean {
    return this.clarifies.has(id);
  }

  /** Pending `requestUserInput` questions, for client reconnect hydration. */
  listClarifies(): PendingClarify[] {
    return [...this.clarifies.entries()].map(([id, group]) => group.questions.get(id)!.clarify);
  }

  /** Answer one dock question; codex hears back once the whole request is answered. */
  resolveClarify(id: number, answer: string): void {
    const group = this.clarifies.get(id);
    if (!group) throw new Error('That question is gone.');
    const text = answer.trim();
    if (!text) throw new Error('Codex needs a non-empty answer.');
    // Do not consume the question unless the answer can reach codex.
    if (!this.proc) throw new Error('Codex is no longer running; that question has expired.');
    const question = group.questions.get(id)!;
    group.answers[question.questionId] = { answers: userInputAnswers(question.options, text) };
    const remaining = [...group.questions.keys()].some((other) => other !== id && this.clarifies.get(other) === group);
    if (remaining) {
      this.clarifies.delete(id);
      this.emit('notification', { method: 'tiller/clarifyResolved', params: { id } });
      return;
    }
    this.finishQuestions(group);
  }

  dispose(): void {
    const proc = this.proc;
    for (const pending of this.pending.values()) pending.reject(new HttpError(503, 'unavailable', true, 'codex app-server disposed'));
    this.pending.clear();
    this.approvals.clear();
    this.wireIds.clear();
    this.abandonQuestions();
    this.buffer = '';
    if (!proc) return;
    this.proc = null;
    this.ready = null;
    try {
      proc.stdin.end();
      proc.kill('SIGTERM');
    } catch {
      /* shutting down anyway */
    }
  }
}
