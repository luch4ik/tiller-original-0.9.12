/** Owner-only transport to the laptop helm behind its reverse SSH tunnel. */
import { mintSessionToken } from './auth.js';
import { HttpError } from './httpError.js';
import { isDefinitelyBeforeSubmit, RejectedBeforeSubmit } from './turnSubmissions.js';
import type { UploadStore } from './uploads.js';
import path from 'node:path';
import { WebSocket } from 'ws';

export type SessionInventory = { desktop: Record<string, unknown>; headedAgents: unknown[]; sessions: any[] };
/** The Live drawer follows visible terminals. Detached workers remain available
 * through an explicit inventory request and their existing thread IDs. */
export function displaySessionInventory<T extends { sessions: any[] }>(value: T, includeDetached = false): T {
  return includeDetached ? value : { ...value, sessions: value.sessions.filter(s => !s.detached || s.live) };
}
const REMOTE_ID = /^(claude|terminal)-laptop-(.+)$/;
const HOST_ID = /^(claude|terminal)-(.+)$/;
const MEDIA_PREFIX = '/__tiller_laptop__';
const OFFLINE = 'Laptop is unreachable. Keep it awake and connected; Live sessions will reconnect automatically.';
const PROMPT_OFFSET = 1_000_000_000_000;
/** How long a desk-presence answer is reused: a burst of session cards asks once. */
const DESK_FRESH_MS = 10_000;
/** A listing this young is served as is. */
const SESSIONS_FRESH_MS = 2000;
/** How long a listing may take: the laptop helm answers in 2-7 s when other sessions load it. */
const SESSIONS_TIMEOUT_MS = 15_000;
/** How long a reader waits for a refresh before it is answered from the cache. */
const SESSIONS_WAIT_MS = 1500;
/** The oldest list still shown (marked stale) while the laptop cannot answer. */
const SESSIONS_KEEP_MS = 10 * 60_000;
export function localPromptId(id: number): number | null {
  return Number.isSafeInteger(id) && id <= -PROMPT_OFFSET ? -id - PROMPT_OFFSET : null;
}
function laptopPrompt(row: any): any {
  return { ...laptopResult(row), id: -PROMPT_OFFSET - row.id };
}
/** Hermes and live-terminal rows name their thread at the top; Claude and Codex approvals only inside `params`. */
function promptThread(row: any): string | null {
  const id = row?.threadId ?? row?.params?.threadId;
  return typeof id === 'string' ? id : null;
}
type PromptKind = 'approvals' | 'clarifies';
/** How long one question may take to answer on the laptop: a live terminal is answered by typing into it. */
const ANSWER_TIMEOUT_MS = 45_000;

/** A thread that lives in a session on the laptop, as this helm names it. */
export function isLaptopSessionThread(id: unknown): boolean {
  return typeof id === 'string' && REMOTE_ID.test(id);
}

export function laptopThreadId(id: string): string {
  return id.replace(HOST_ID, '$1-laptop-$2');
}
export function localThreadId(id: unknown): string | null {
  return typeof id === 'string' && REMOTE_ID.test(id) ? id.replace(REMOTE_ID, '$1-$2') : null;
}
export function laptopMediaPath(file: string): string { return MEDIA_PREFIX + file; }
export function localMediaPath(file: string): string | null {
  return file.startsWith(MEDIA_PREFIX + '/') ? file.slice(MEDIA_PREFIX.length) : null;
}

/** Only protocol identity/media fields change; transcript text and item IDs stay intact. */
export function laptopResult(value: any, key = '', media = false): any {
  if (key === 'arguments') return value;
  if (typeof value === 'string') {
    if (key === 'threadId' || key === 'thread_id') return laptopThreadId(value);
    if ((['imagePath', 'images'].includes(key) || (key === 'path' && media)) && value.startsWith('/') && !localMediaPath(value)) return laptopMediaPath(value);
    return value;
  }
  if (Array.isArray(value)) return value.map(v => laptopResult(v, key, media));
  if (!value || typeof value !== 'object') return value;
  const mediaShape = ['localImage', 'image', 'imageView', 'audio', 'video', 'media', 'generatedImage'].includes(value.type)
    || ['image', 'media', 'audio', 'video', 'images', 'attachments'].includes(key);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k,
    k === 'id' && key === 'thread' && typeof v === 'string' ? laptopThreadId(v) : laptopResult(v, k, mediaShape),
  ]));
}

export class LaptopBridge {
  private controller: AbortController | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private cursor = '';
  private connected = false;
  /** The last good inventory and when the laptop produced it. Kept through
   * refreshes, pushes and outages: the drawer shows it (marked stale) rather
   * than an error while the laptop is slow or away. */
  private cache: { at: number; value: SessionInventory } | null = null;
  /** A push or reconnect said the cached list moved: refresh on the next read. */
  private dirty = false;
  private listing: Promise<SessionInventory> | null = null;
  private watched = new Map<string, number>();
  private reconnectGeneration = 0;
  /** The laptop's waiting prompts as last seen (laptop id → VPS row): a list fetch replaces them, its
   * event stream keeps them current, and they answer for a laptop too slow to list (owner audit 2026-10-24:
   * cards vanished whenever the laptop missed the 3 s list deadline). */
  private prompted: Record<PromptKind, Map<number, any>> = { approvals: new Map(), clarifies: new Map() };
  private notify: ((method: string, params: any) => void) | null = null;

  constructor(private url: string, private secret: string, private request: typeof fetch = fetch) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('Invalid laptop bridge URL.');
    }
    this.url = url.replace(/\/$/, '');
  }

  private headers(): Record<string, string> {
    return { authorization: 'Bearer ' + mintSessionToken(this.secret, Date.now(), 60_000), 'x-tiller-laptop-hop': '1' };
  }

  async fetch(route: string, init: RequestInit = {}, timeout = 15_000): Promise<Response> {
    try {
      return await this.request(this.url + route, {
        ...init, redirect: 'error', headers: { ...this.headers(), ...init.headers },
        signal: init.signal ?? AbortSignal.timeout(timeout),
      });
    } catch (error) {
      if (isDefinitelyBeforeSubmit(error)) throw new RejectedBeforeSubmit(OFFLINE, { status: 503, code: 'unavailable' });
      throw new HttpError(503, 'unavailable', true, OFFLINE);
    }
  }

  private async json(route: string, body?: unknown, timeout?: number): Promise<any> {
    const response = await this.fetch(route, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }, timeout);
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      // The laptop refusing THIS bridge (secret drift, clock skew on its minted
      // token) says nothing about the phone's own session: passed through as
      // 401 it signed the phone out. It is an upstream failure here.
      if (response.status === 401 || response.status === 403) {
        throw new HttpError(502, 'laptop_auth', false, 'The laptop refused this helm. Check that both share the owner secret.');
      }
      // The laptop helm speaks the same error dialect: keep its verdict, so a
      // gone laptop thread is a 404 here too, not a generic bridge failure.
      const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
      throw new HttpError(status, typeof result?.code === 'string' ? result.code : status >= 500 ? 'upstream_error' : 'invalid',
        result?.retryable === true, result?.error || `Laptop request failed (${response.status}).`);
    }
    if (!result || typeof result !== 'object') throw new Error('Invalid response from laptop.');
    return result;
  }

  private desk: { at: number; inUse: Promise<boolean | null> } | null = null;
  /** Whether the owner is at the laptop (deskPresence.ts), cached briefly; null when it cannot say. */
  deskInUse(now = Date.now()): Promise<boolean | null> {
    if (this.desk && now - this.desk.at < DESK_FRESH_MS) return this.desk.inUse;
    const inUse = this.json('/api/desk/presence', undefined, 2500)
      .then((body) => typeof body?.inUse === 'boolean' ? body.inUse : null)
      .catch(() => null);
    this.desk = { at: now, inUse };
    return inUse;
  }

  private inventory(body: any): SessionInventory {
    if (!Array.isArray(body?.sessions)) throw new Error('Invalid laptop sessions response.');
    return {
      desktop: { ...body.desktop, laptopConnected: true }, headedAgents: body.headedAgents ?? [],
      sessions: body.sessions.filter((s: any) => typeof s?.id === 'string' && HOST_ID.test(s.id)).map((s: any) => ({
        ...s, id: laptopThreadId(s.id), source: 'laptop',
      })),
    };
  }

  async sessions(limit: number, includeDetached = false): Promise<SessionInventory> {
    const cached = this.cache;
    if (!cached || this.dirty || Date.now() - cached.at > SESSIONS_FRESH_MS) {
      // One shared 120-row fetch avoids a new remote scan for each browser/phone.
      const refresh = this.listing ??= this.json('/api/claude/sessions?limit=120&includeDetached=1', undefined, SESSIONS_TIMEOUT_MS)
        .then(body => {
          const value = this.inventory(body);
          this.cache = { at: Date.now(), value };
          this.dirty = false;
          return value;
        }).finally(() => { this.listing = null; });
      if (!cached || Date.now() - cached.at > SESSIONS_KEEP_MS) {
        await refresh; // nothing recent enough to show: the laptop's answer, or its failure
      } else {
        // Under load the laptop takes seconds to list (measured 2-7 s at load 30+):
        // a quick answer still lands in this reply, a slow one in the next.
        refresh.catch(() => {});
        await Promise.race([refresh.catch(() => {}), new Promise(resolve => setTimeout(resolve, SESSIONS_WAIT_MS).unref())]);
      }
    }
    const current = this.cache!;
    const value = current.value;
    const stale = this.dirty || Date.now() - current.at > SESSIONS_FRESH_MS + SESSIONS_TIMEOUT_MS;
    // Always include live/detached sessions, even beyond the history limit.
    let history = 0;
    return displaySessionInventory({
      ...value,
      desktop: { ...value.desktop, laptopConnected: this.connected, ...(stale ? { stale: true, listedAt: current.at } : {}) },
      sessions: value.sessions.filter(s => s.live || s.detached || ++history <= limit),
    }, includeDetached);
  }

  /** The laptop's screen socket (screen.ts), opened as this bridge: same
   * minted session and hop marker as every other laptop request. */
  screen(): WebSocket {
    return new WebSocket(this.url.replace(/^http/, 'ws') + '/api/screen/ws', {
      headers: this.headers(), maxPayload: 1024 * 1024, handshakeTimeout: 15_000,
    });
  }

  async sessionNaming(settings?: unknown): Promise<any> {
    return this.json('/api/claude/session-naming', settings);
  }

  /** The Live drawer's "+": a fresh interactive agent on the laptop. The
   * spawned agent self-registers, so the next inventory shows it. */
  async spawnSession(engine: 'claude' | 'codex', cwd?: string): Promise<any> {
    return this.json('/api/claude/sessions/spawn', { engine, ...(cwd ? { cwd } : {}) }, 30_000);
  }

  async rpc(method: string, params: any, uploads: Pick<UploadStore, 'read'>): Promise<any> {
    const id = localThreadId(params?.threadId);
    if (!id) throw new HttpError(400, 'invalid', false, 'Invalid laptop thread.');
    if (!/^(?:thread\/(?:read|resume|status|name\/set|setMode|archive|unarchive|takeover)|turn\/(?:start|steer|interrupt|queue|queue\/cancel|terminal-send|terminal-steer|terminal-interrupt))$/.test(method)) {
      throw new HttpError(400, 'unsupported', false, 'Unsupported laptop session operation.');
    }
    const remote = { ...params, threadId: id };
    if (Array.isArray(params.input)) {
      remote.input = [];
      for (const part of params.input) {
        if (part?.type !== 'localImage') {
          const reference = part?.type === 'text' && typeof part.text === 'string'
            ? part.text.match(/^(Attached file: \[([^\]\r\n]*)\]\()([^\r\n]+)(\)\r?\nThis is a host-file reference;[\s\S]*)$/)
            : null;
          if (reference) {
            const file = await this.upload(reference[3], reference[2], uploads);
            remote.input.push({ ...part, text: reference[1] + file + reference[4] });
          } else remote.input.push(part);
          continue;
        }
        // A VPS path has no meaning on the laptop. Only indexed uploads can cross hosts.
        remote.input.push({ ...part, path: await this.upload(part.path, part.name, uploads) });
      }
    }
    const result = await this.json('/api/rpc', { method, params: remote }, 60_000);
    if (method === 'thread/read' || method === 'thread/resume') {
      this.watched.delete(id);
      this.watched.set(id, Date.now());
      if (this.watched.size > 100) this.watched.delete(this.watched.keys().next().value!);
    }
    if (method === 'thread/archive') this.watched.delete(id);
    return laptopResult(result.result);
  }

  private async upload(file: string, name: string | undefined, uploads: Pick<UploadStore, 'read'>): Promise<string> {
    const bytes = uploads.read(file);
    const response = await this.fetch('/api/upload?name=' + encodeURIComponent(name || path.basename(file)), {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(bytes),
    }, 30_000);
    const uploaded = await response.json();
    if (!response.ok || typeof uploaded?.path !== 'string') throw new Error('Could not send attachment to laptop.');
    return uploaded.path;
  }

  async prompts(kind: PromptKind): Promise<any[]> {
    const body = await this.json('/api/' + kind, undefined, 3000);
    const fresh = new Map<number, any>();
    for (const row of body[kind] ?? []) {
      const thread = promptThread(row);
      if (!Number.isSafeInteger(row?.id) || !thread || !HOST_ID.test(thread)) continue;
      fresh.set(row.id, laptopPrompt(row));
    }
    this.prompted[kind] = fresh;
    return [...fresh.values()];
  }

  /** The laptop's prompts, or — when it does not answer in time — the last ones it reported, flagged partial. */
  async promptList(kind: PromptKind): Promise<{ rows: any[]; partial: boolean }> {
    try { return { rows: await this.prompts(kind), partial: false }; }
    catch { return { rows: [...this.prompted[kind].values()], partial: true }; }
  }

  async answer(kind: PromptKind, id: number, body: any, uploads: Pick<UploadStore, 'read'>): Promise<any> {
    const remoteId = localPromptId(id);
    if (remoteId === null) throw new Error('Invalid laptop question.');
    const remote = { ...body };
    if (Array.isArray(body.attachments)) {
      remote.attachments = [];
      for (const file of body.attachments) remote.attachments.push(await this.upload(file, undefined, uploads));
    }
    const result = await this.json('/api/' + kind + '/' + remoteId, remote, ANSWER_TIMEOUT_MS);
    this.prompted[kind].delete(remoteId);
    return result;
  }

  /** After a reconnect: what changed while the stream was down reaches clients as ordinary events. */
  private async refreshPrompts(generation: number): Promise<void> {
    for (const kind of ['approvals', 'clarifies'] as const) {
      const before = this.prompted[kind];
      try { await this.prompts(kind); } catch { continue; }
      if (generation !== this.reconnectGeneration) return;
      const after = this.prompted[kind];
      const event = kind === 'approvals' ? 'approval' : 'clarify';
      for (const [id, row] of before) if (!after.has(id)) this.notify?.(`tiller/${event}Resolved`, { id: row.id });
      for (const [id, row] of after) if (!before.has(id)) this.notify?.(`tiller/${event}Requested`, row);
    }
  }

  start(notify: (method: string, params: any) => void): void {
    this.notify = notify;
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.reconnectGeneration++;
    this.controller?.abort();
    if (this.retry) clearTimeout(this.retry);
  }

  private async connect(): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    // Includes initial headers and idle reads; laptop heartbeats every 15 s.
    let watchdog = setTimeout(() => controller.abort(), 25_000);
    try {
      const response = await this.fetch('/api/events', {
        signal: controller.signal, headers: this.cursor ? { 'last-event-id': this.cursor } : {},
      });
      if (!response.ok || !response.body) throw new Error('Laptop event stream unavailable.');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          clearTimeout(watchdog);
          watchdog = setTimeout(() => controller.abort(), 45_000);
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let boundary: number;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            this.frame(buffer.slice(0, boundary));
            buffer = buffer.slice(boundary + 2);
          }
          if (buffer.length > 8 * 1024 * 1024) throw new Error('Oversized laptop event.');
        }
      } finally { await reader.cancel().catch(() => {}); }
    } catch { /* One retry loop; normal cloud chat stays independent. */ }
    finally {
      clearTimeout(watchdog);
      if (this.connected && !this.stopped) {
        this.connected = false;
        this.dirty = true;
        this.notify?.('tiller/laptopStatus', { connected: false, error: OFFLINE });
      }
      if (!this.stopped) {
        this.retry = setTimeout(() => void this.connect(), 2000);
        this.retry.unref();
      }
    }
  }

  private async resumeRecent(generation: number): Promise<void> {
    await this.sessions(120, true);
    if (this.listing) await this.listing;
    if (this.dirty || !this.cache || generation !== this.reconnectGeneration) return;
    // Full lifetime inventory on reconnect too: detached workers stay visible.
    this.notify?.('tiller/sessions', displaySessionInventory(this.cache.value, true));
    const live = new Set(this.cache.value.sessions.filter(row => row.live || row.detached).map(row => localThreadId(row.id)));
    const now = Date.now();
    for (const [id, openedAt] of this.watched) if (now - openedAt > 30 * 60_000) this.watched.delete(id);
    const pending = [...this.watched.keys()].filter(id => live.has(id));
    const worker = async () => {
      while (generation === this.reconnectGeneration && this.connected) {
        const id = pending.shift();
        if (!id) return;
        await this.json('/api/rpc', { method: 'thread/resume', params: { threadId: id } }, 60_000).catch(() => {});
      }
    };
    await Promise.all([worker(), worker()]);
  }

  private frame(frame: string): void {
    const lines = frame.split('\n');
    const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    if (!data) return;
    let event: any;
    try { event = JSON.parse(data); } catch { return; }
    if (lines.includes('event: ready')) {
      // Sequence numbers reset on a laptop restart; never retain a larger old cursor.
      if (Number.isSafeInteger(event.seq)) this.cursor = String(event.seq);
      this.connected = true;
      this.dirty = true;
      this.notify?.('tiller/laptopStatus', { connected: true });
      // Wait for an actual fresh inventory; stale display data must never re-arm
      // sessions whose terminal disappeared while the laptop was asleep.
      const generation = ++this.reconnectGeneration;
      void this.resumeRecent(generation).catch(() => {});
      void this.refreshPrompts(generation).catch(() => {});
      return;
    }
    const cursor = lines.find(l => l.startsWith('id:'))?.slice(3).trim();
    if (cursor) this.cursor = cursor;
    if (event.method === 'tiller/sessions') {
      try {
        // Full lifetime inventory: detached workers stay visible to the app.
        const payload = displaySessionInventory(this.inventory(event.params), true);
        // A default-limit push must not overwrite the larger GET cache, only
        // say it moved.
        this.dirty = true;
        this.notify?.(event.method, payload);
      } catch { /* malformed inventory is not an empty inventory */ }
    } else if (/^tiller\/(?:approval|clarify)(?:Requested|Resolved)$/.test(event.method) && Number.isSafeInteger(event.params?.id)) {
      // Resolution events carry no threadId; numeric namespaces cannot collide with VPS prompts.
      const kind: PromptKind = event.method.includes('approval') ? 'approvals' : 'clarifies';
      const prompts = this.prompted[kind];
      const row = laptopPrompt(event.params);
      if (event.method.endsWith('Requested')) {
        const thread = promptThread(event.params);
        if (!thread || !HOST_ID.test(thread)) return;
        prompts.set(event.params.id, row);
      } else if (!prompts.delete(event.params.id)) return;
      this.notify?.(event.method, row);
    } else if (typeof (event.params?.threadId ?? event.params?.thread?.id) === 'string' && HOST_ID.test(event.params.threadId ?? event.params.thread.id)) {
      this.notify?.(event.method, laptopResult(event.params));
    }
  }
}
