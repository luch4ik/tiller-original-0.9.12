/**
 * The wire. Plain HTTP + one EventSource — the server owns the codex process
 * and re-exposes it as JSON-RPC-over-POST plus a replayable SSE stream
 * (`Last-Event-ID` resumes after a dropped mobile connection).
 */
import { getShowLaptopSessions } from './preferences';
import { parseSessionNaming, type SessionNamingSettings } from './sessionNaming';
import { diagnostic, refreshDiagnostics, configureDiagnostics, setBrowserDiagnostics } from './diagnostics';
import { clearCachedCapabilities } from './capabilities';
import {
  parseClarify,
  type Approval,
  type Clarify,
  type PromptSnapshot,
  type DirEntry,
  type ModelChoice,
  type ProxyHealth,
  type QueuedMessage,
  type StreamEvent,
  type TerminalInfo,
  type ThreadSummary,
  type TItem,
} from './protocol';

/**
 * A request the helm (or the edge in front of it) refused. `fromHelm` tells
 * the two apart: the helm always answers JSON with an `error`, while a 502
 * page from the edge during a restart is the network's problem, not the
 * request's — and must read as a connection blip, never as "Turn failed".
 */
export class RpcError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryable: boolean | null;
  readonly fromHelm: boolean;
  constructor(
    message: string,
    detail: { status?: number; code?: string | null; retryable?: boolean | null; fromHelm?: boolean } = {},
  ) {
    super(message);
    this.name = 'RpcError';
    this.status = detail.status ?? 0;
    this.code = detail.code ?? null;
    this.retryable = detail.retryable ?? null;
    this.fromHelm = detail.fromHelm ?? true;
  }
}

/** The helm's JSON error body (`{error, code, retryable}`), or an honest stand-in. */
function errorFrom(res: Response, payload: any): RpcError {
  const fromHelm = !!payload && typeof payload === 'object' && typeof payload.error === 'string';
  return new RpcError(fromHelm ? payload.error : `Request failed (${res.status})`, {
    status: res.status,
    code: typeof payload?.code === 'string' ? payload.code : null,
    retryable: typeof payload?.retryable === 'boolean' ? payload.retryable : null,
    fromHelm,
  });
}

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
    signal,
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw errorFrom(res, payload);
  return payload as T;
}

/**
 * The request never reached a working helm: no network, a timeout, or the
 * edge answering for a helm that is restarting. These belong to the
 * connection strip; a notice in the transcript would blame the turn.
 */
export function isConnectionError(err: unknown): boolean {
  if (err instanceof RpcError) return !err.fromHelm && (err.status === 0 || err.status >= 500);
  if (err instanceof TypeError) return true; // fetch's "Failed to fetch" / "Load failed"
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

/** The helm no longer holds what the request named (a resolved prompt, a finished turn). */
export function isGoneError(err: unknown): boolean {
  if (err instanceof RpcError && (err.status === 404 || err.status === 410)) return true;
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /\b(is gone|already (resolved|answered|decided)|no (longer )?pending|not pending|expired|unknown approval|no pending)\b/i.test(message);
}

/** The helm says nothing is running to stop — a Stop that has nothing to do. */
export function isNothingToStop(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /\b(no (active|running|current) (turn|run)|not running|nothing to (stop|interrupt)|no turn (is )?(in progress|running)|already (finished|completed|ended|stopped))\b/i.test(message);
}

/** Issue a JSON-RPC call against codex, via our server. */
export async function rpc<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> {
  const started=performance.now();
  try {
    const { result } = await post<{ result: T }>('/api/rpc', { method, params: params ?? null }, signal);
    diagnostic('client.request',{durationMs:performance.now()-started,status:200,operation:'rpc',outcome:'ok'});
    return result;
  } catch(error) {
    diagnostic('client.request',{durationMs:performance.now()-started,status:0,operation:'rpc',outcome:signal?.aborted?'aborted':'error'});
    throw error;
  }
}

export async function sessionNamingSettings(settings?: Pick<SessionNamingSettings, 'enabled' | 'model'>): Promise<SessionNamingSettings> {
  if (settings) return parseSessionNaming(await post('/api/claude/session-naming', settings));
  const response = await fetch('/api/claude/session-naming', { credentials: 'same-origin' });
  if (!response.ok) throw new RpcError(`Could not load session naming settings (${response.status}).`);
  return parseSessionNaming(await response.json());
}

// ------------------------------------------------------------------- auth

export async function authenticate(token: string): Promise<void> {
  await post('/api/session', { token });
  // A newly paired person must explicitly opt into this tab's collection.
  setBrowserDiagnostics(false);configureDiagnostics(false,0);
  clearCachedCapabilities();
  if (!await hasSession()) {
    throw new RpcError('The browser did not retain the session cookie. Check HTTPS and cookie permissions.');
  }
}

export async function hasSession(): Promise<boolean> {
  const ok=(await sessionState()) === 'ok';
  if(ok)void refreshDiagnostics();
  return ok;
}

/**
 * The launch question with all three answers kept apart. Folding "unknown"
 * into "signed out" sent a PWA that launched offline — or during a helm
 * restart's 502 — to the token screen for good. Never throws.
 */
export async function sessionCheck(): Promise<'ok' | 'unauthenticated' | 'unknown'> {
  try {
    const state = await sessionState();
    if (state === 'ok') void refreshDiagnostics();
    return state;
  } catch {
    return 'unknown';
  }
}

/**
 * Slide the session forward so a home-screen app used now and then never
 * meets an expired cookie. An older helm answers 404 and the cookie it
 * issued keeps its own lifetime; nothing here is worth an error.
 */
export async function refreshSession(): Promise<boolean> {
  try {
    const res = await fetch('/api/session/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: '{}',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Why a pairing link (or typed token) did not sign this device in. */
export type PairingFailure = {
  reason: 'used' | 'invalid' | 'rate-limited' | 'unreachable' | 'cookie' | 'unknown';
  message: string;
};

/** Plain words for a failed exchange — the Gate shows these instead of a blank form. */
export function pairingFailure(err: unknown): PairingFailure {
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (isConnectionError(err)) {
    return { reason: 'unreachable', message: "Can't reach your helm. Check your connection, then try again." };
  }
  if (err instanceof RpcError) {
    if (/already been used/i.test(message)) {
      return { reason: 'used', message: 'This pairing link was already used. Ask for a new link, or enter an access token.' };
    }
    if (err.status === 429) return { reason: 'rate-limited', message };
    if (err.status === 401 || err.status === 403) {
      return { reason: 'invalid', message: 'This pairing link has expired or is not valid for this helm. Ask for a new link, or enter an access token.' };
    }
  }
  if (/cookie/i.test(message)) return { reason: 'cookie', message };
  return { reason: 'unknown', message: message || 'Pairing failed. Try again.' };
}

/** Distinguishes "the helm says no" from "the helm is unreachable": a 502 from
 * the edge during a helm restart must never send an enrolled client to the Gate. */
export async function sessionState(): Promise<'ok' | 'unauthenticated' | 'unknown'> {
  const res = await fetch('/api/session', { credentials: 'same-origin' });
  if (res.status === 401 || res.status === 403) return 'unauthenticated';
  if (!res.ok) return 'unknown';
  const body = await res.json().catch(() => null);
  if (!body || typeof body !== 'object') return 'unknown';
  return body.authenticated ? 'ok' : 'unauthenticated';
}

// -------------------------------------------------------------- approvals

export async function sendDecision(id: number, decision: string): Promise<void> {
  await post(`/api/approvals/${id}`, { decision });
}

/** Approvals parked before this page loaded — fetched once on boot. */
export async function listPendingApprovals(): Promise<Approval[]> {
  return (await pendingApprovals()) ?? [];
}

/** The helm's pending approvals, or null when it could not be asked — an
 * unanswered request is not proof that nothing waits. `partial`: the laptop's
 * share is its last report (it missed the helm's deadline). */
export async function pendingApprovalList(): Promise<PromptSnapshot<Approval> | null> {
  try {
    const res = await fetch('/api/approvals', { credentials: 'same-origin' });
    if (!res.ok) return null;
    const body = await res.json();
    return Array.isArray(body?.approvals)
      ? { rows: body.approvals.filter((a: unknown): a is Approval => !!a && typeof (a as Approval).id === 'number'), partial: body.partial === true }
      : null;
  } catch {
    return null;
  }
}

export async function pendingApprovals(): Promise<Approval[] | null> {
  return (await pendingApprovalList())?.rows ?? null;
}

/** Pending clarifying questions (Hermes clarify, Claude AskUserQuestion, live terminals), or null when unreachable. */
export async function pendingClarifyList(): Promise<PromptSnapshot<Clarify> | null> {
  try {
    const res = await fetch('/api/clarifies', { credentials: 'same-origin' });
    if (!res.ok) return null;
    const body = await res.json();
    if (!Array.isArray(body?.clarifies)) return null;
    return { rows: body.clarifies.map(parseClarify).filter((c: Clarify | null): c is Clarify => c !== null), partial: body.partial === true };
  } catch {
    return null;
  }
}

export async function pendingClarifies(): Promise<Clarify[] | null> {
  return (await pendingClarifyList())?.rows ?? null;
}

/** Answer a parked question; the blocked run resumes. */
export async function answerClarify(id: number, answer: string, attachments: string[] = []): Promise<void> {
  await post(`/api/clarifies/${id}`, { answer, attachments });
}

// -------------------------------------------------------------- catalogue

/**
 * The model catalogue is ~1.7k entries and costs a codex round-trip plus a
 * proxy fetch, so it's loaded once per page and shared by every opener.
 * Comes with the proxy's key-pool health so the picker can flag dry pools.
 */
export type ModelCatalog = {
  models: ModelChoice[];
  proxy: ProxyHealth | null;
  /** Operator-declared known-good model for fresh clients. */
  suggested: ModelChoice | null;
  /** The hermes default route: `env` is the operator's, `model` is what runs
      today — `pinned` when a completed retry promoted an alternative. */
  hermesDefault?: HermesDefault;
  /** Set when the catalogue could not be read — an empty list then means
      "unknown", not "no models", and the picker should offer a retry. */
  error?: string;
};

export type HermesDefault = {
  model: string;
  env: string;
  pinned: boolean;
  since?: number;
  reason?: string;
};

/** One entry per scope — the `routes` shape must not stand in for the full list. */
const catalogCache = new Map<string, Promise<ModelCatalog>>();

/** `routes` is the small startup shape (engines + default); omit it for the full picker list. */
export function modelCatalog(scope?: 'routes'): Promise<ModelCatalog> {
  const key = scope ?? 'full';
  let cached = catalogCache.get(key);
  if (!cached) {
    cached = fetch(scope ? '/api/models?scope=routes' : '/api/models', { credentials: 'same-origin' })
      .then((res) => {
        if (!res.ok) throw new RpcError(`Model catalogue unavailable (${res.status})`, { status: res.status, fromHelm: res.status < 500 });
        return res.json();
      })
      .then((body): ModelCatalog => ({
        models: body.models ?? [],
        proxy: body.proxy ?? null,
        suggested: body.suggested ?? null,
        ...(isHermesDefault(body.hermesDefault) ? { hermesDefault: body.hermesDefault } : {}),
      }))
      .catch((err: unknown) => {
        catalogCache.delete(key); // let a later open retry
        return {
          models: [],
          proxy: null,
          suggested: null,
          error: isConnectionError(err)
            ? "Can't reach your helm to load models."
            : err instanceof Error && err.message ? err.message : 'Models could not be loaded.',
        };
      });
    catalogCache.set(key, cached);
  }
  return cached;
}

function isHermesDefault(value: unknown): value is HermesDefault {
  return !!value && typeof value === 'object' && typeof (value as HermesDefault).model === 'string';
}

/** Drop one scope (or every scope) so the next opener refetches — the server
    told us the default route moved, so a cached `suggested` would lie. */
export function invalidateModelCatalog(scope?: 'routes'): void {
  if (scope) catalogCache.delete(scope);
  else catalogCache.clear();
}

/** Owner control over the hermes default: `null` clears a retry pin (back to
    the env default), an id pins that route for every future thread. */
export function setHermesDefault(model: string | null): Promise<{ model: string; pinned: boolean }> {
  return post('/api/hermes/default', { model });
}

export function listModels(): Promise<ModelChoice[]> {
  return modelCatalog().then((catalog) => catalog.models);
}

// ------------------------------------------------------------------ peers

export type Peer = { name: string; url: string };

let peerCache: Promise<Peer[]> | null = null;

/** Sibling helms (other Tiller deployments) offered as jump links. */
export function listPeers(): Promise<Peer[]> {
  peerCache ??= fetch('/api/peers', { credentials: 'same-origin' })
    .then((res) => (res.ok ? res.json() : { peers: [] }))
    .then((body) => body.peers ?? [])
    .catch(() => {
      peerCache = null;
      return [];
    });
  return peerCache;
}

// ----------------------------------------------------------------- upload

/** Push a photo to the host so codex can read it as a `localImage`. */
export async function uploadFile(file: File | Blob, name = 'attachment.bin'): Promise<string> {
  const res = await fetch(`/api/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    credentials: 'same-origin',
    body: file,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.path) throw new RpcError(body?.error ?? 'Upload failed');
  return body.path as string;
}
export const uploadImage = uploadFile;

// ------------------------------------------------------------------- tuya

export type TuyaDevice = {
  id: string;
  name: string;
  online: boolean;
  status?: Record<string, unknown>;
  power?: string;
  category?: string;
  active?: boolean;
  usageCount?: number;
  activeSeconds?: number;
  timeCount?: number;
  relevance?: number;
  contextReason?: string | null;
  // Contract v2 (docs/ops/DEVICES-API.md) — all optional; a v1 helm omits them.
  kind?: string;
  source?: string;
  availability?: 'online' | 'offline' | 'unknown';
  reason?: string | null;
  reasonText?: string | null;
  controllable?: boolean;
  controls?: { code: string; type: string; label?: string; values?: string[]; min?: number; max?: number }[];
  gangs?: { code: string; name: string }[];
  lastSeenAt?: number | null;
  lastKnown?: { status: Record<string, unknown>; at: number } | null;
  stale?: boolean;
};

export async function tuyaSnapshot(): Promise<import('./homeDevices').HomeSnapshot> {
  const res = await fetch('/api/tuya/devices?fresh=1', { credentials: 'same-origin' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new RpcError(body?.error ?? `Home request failed (${res.status})`);
  if (!Array.isArray(body?.devices)) throw new RpcError('Home bridge returned no device snapshot.');
  const lan = body?.home?.lan && typeof body.home.lan === 'object' ? body.home.lan : null;
  return { devices: body.devices, observedAt: Number.isFinite(body.observedAt) ? body.observedAt : Date.now(), stale: body.stale === true, lan };
}

export async function tuyaDevices(): Promise<TuyaDevice[]> { return (await tuyaSnapshot()).devices; }

export async function tvStatus(signal?: AbortSignal): Promise<import('./tv').TvState | null> {
  const response = await fetch('/api/tv', { credentials: 'same-origin', signal });
  if (response.status === 403 || response.status === 404) return null;
  if (!response.ok) throw new RpcError('TV connection unavailable');
  const { parseTv } = await import('./tv');
  return parseTv(await response.json());
}

export async function tvCommand(command: string, value?: number | boolean): Promise<void> {
  const requestId = crypto.randomUUID();
  const result = await post<{ ok?: boolean; command?: string; status?: string; request_id?: string }>('/api/tv', {
    command, ...(value === undefined ? {} : { value }), request_id: requestId,
  });
  if (result.ok !== true || result.command !== command || result.request_id !== requestId || result.status !== 'command-accepted') throw new RpcError('TV command not confirmed');
}

export async function infraredRemotes(signal?: AbortSignal): Promise<import('./infrared').InfraredRemote[]> {
  const response = await fetch('/api/tuya/ir', { credentials: 'same-origin', signal });
  if (!response.ok) throw new RpcError('IR capabilities unavailable');
  const { parseInfrared } = await import('./infrared');
  return parseInfrared(await response.json());
}

export async function infraredCommand(deviceId: string, key: string, requestId: string): Promise<void> {
  const result = await post<{ok?: boolean; status?: string; device_id?: string; key?: string}>('/api/tuya/ir', {
    device_id: deviceId, key, request_id: requestId,
  });
  if (result.ok !== true || result.status !== 'command-accepted' || result.device_id !== deviceId || result.key !== key) {
    throw new RpcError('IR command not confirmed');
  }
}

export type AcState = {
  power: 'on' | 'off' | 'unknown'; mode: string; temp: number; fan: string; updated: string | null; timers: string[]; readback: false;
  /** Contract v2: the remembered state is older than 12 h; seconds since it was set; why it is old. */
  stale?: boolean; ageS?: number | null; staleReason?: string | null;
};
export type AcCommand = { action: 'on' | 'off' | 'set' | 'toggle' | 'sync' | 'timer'; temp?: number; mode?: string; fan?: string;
  power?: 'on' | 'off'; timer?: 'on' | 'off' | 'cancel'; minutes?: number };

/** null when this helm has no AC control at all (isolated workspaces). */
export async function acStatus(signal?: AbortSignal): Promise<AcState | null> {
  const response = await fetch('/api/tuya/ac', { credentials: 'same-origin', signal });
  if (response.status === 403 || response.status === 404) return null;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new RpcError(body?.error ?? 'AC control unavailable');
  return body as AcState;
}

export async function acCommand(command: AcCommand): Promise<AcState | null> {
  const result = await post<{ ok?: boolean; state?: AcState | null }>('/api/tuya/ac', command);
  if (result.ok !== true) throw new RpcError('AC command not confirmed');
  return result.state ?? null;
}

export async function tuyaCommand(deviceId: string, code: string, value: unknown): Promise<void> {
  const result = await post<{ok?: boolean}>('/api/tuya/command', { device_id: deviceId, code, value });
  if (result.ok === false) throw new RpcError('Device rejected the command');
}

export async function tuyaShadow(deviceId: string): Promise<Record<string, unknown>> {
  const response = await fetch('/api/tuya/shadow/' + encodeURIComponent(deviceId), { credentials: 'same-origin' });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.error || body.status?.error || !body.status || typeof body.status !== 'object' || !Object.keys(body.status).length) throw new RpcError('Live device verification unavailable');
  if (body.via === 'snapshot' || body.stale === true) throw new RpcError('Saved state cannot confirm this command');
  return body.status;
}

export async function homeEvents(since: number): Promise<import('./homeDevices').HomeFeed> {
  const response = await fetch('/api/tuya/events?since=' + since, { credentials: 'same-origin' });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !Array.isArray(body.events)) throw new RpcError('Home activity is unavailable');
  return body;
}

// ----------------------------------------------------------------- unfurl

export type Unfurl = {
  url: string;
  host: string;
  /** `video` for YouTube and friends; `image`/`file` when the link is a file, not a page. */
  kind?: 'page' | 'image' | 'video' | 'audio' | 'file';
  title: string | null;
  description: string | null;
  siteName?: string | null;
  image: string | null;
  favicon?: string | null;
  author?: string | null;
};

/** Link previews this page load has asked for (newest last, bounded). */
const unfurlCache = new Map<string, Promise<Unfurl | null>>();
const unfurlResolved = new Map<string, Unfurl | null>();
const UNFURL_CACHE_MAX = 300;

/** A preview already in hand: the card renders it on its first frame. `undefined` = not yet known. */
export function cachedUnfurl(url: string): Unfurl | null | undefined {
  return unfurlResolved.has(url) ? unfurlResolved.get(url)! : undefined;
}

/** OpenGraph/oEmbed preview for a link (server/src/unfurl.ts) — cached per page load. */
export function unfurl(url: string): Promise<Unfurl | null> {
  let pending = unfurlCache.get(url);
  if (!pending) {
    pending = fetch(`/api/unfurl?url=${encodeURIComponent(url)}`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() as Promise<Unfurl> : null))
      .catch(() => null)
      .then((value) => {
        unfurlResolved.set(url, value);
        // A failed request (offline, helm restarting) is asked again next time.
        if (value === null) { unfurlCache.delete(url); unfurlResolved.delete(url); }
        return value;
      });
    unfurlCache.set(url, pending);
    while (unfurlCache.size > UNFURL_CACHE_MAX) {
      const oldest = unfurlCache.keys().next().value as string;
      unfurlCache.delete(oldest);
      unfurlResolved.delete(oldest);
    }
  }
  return pending;
}

// ----------------------------------------------------------------- studio

export function genImage(prompt: string): Promise<{ path: string }> {
  return post('/api/gen/image', { prompt });
}

export function genSpeech(text: string): Promise<{ path: string }> {
  return post('/api/gen/speech', { text }, AbortSignal.timeout(100_000));
}
export type CallRecord={id:string;ts:number;contact:string;file:string;preset:string;threadId:string|null;excerpt:string};
export async function listCalls():Promise<CallRecord[]> {
 const r=await fetch('/api/calls',{credentials:'same-origin'});
 if(!r.ok)throw new RpcError('Call history is unavailable.');
 return (await r.json()).calls;
}
export function prepareCall(transcript:string,file:string,contact:string,preset:string):Promise<{prompt:string;model:string|null;provider:string|null;callId:string}> {
 return post('/api/studio/reflect-prepare',{transcript,file,contact,preset});
}
export function attachCallThread(id:string,threadId:string):Promise<{ok:boolean}> {
 return post('/api/calls/'+encodeURIComponent(id)+'/thread',{threadId});
}

export function genVideo(prompt: string): Promise<{ taskId: string }> {
  return post('/api/gen/video', { prompt });
}

export async function pollVideoTask(
  taskId: string,
): Promise<{ status: string; path?: string; error?: string }> {
  const res = await fetch(`/api/gen/video/${encodeURIComponent(taskId)}`, {
    credentials: 'same-origin',
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new RpcError(body?.error ?? `Video status failed (${res.status})`);
  return body;
}

/** Audio blob → text, via the proxy's transcription route (≤30MB). */
export async function speechToText(blob: Blob, name = 'mic.webm', model?: string): Promise<string> {
  const query = model ? `&model=${encodeURIComponent(model)}` : '';
  const res = await fetch(`/api/stt?name=${encodeURIComponent(name)}${query}`, {
    method: 'POST',
    credentials: 'same-origin',
    body: blob,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.text) throw new RpcError(body?.error ?? 'Transcription failed');
  return body.text as string;
}

/** STT models the helm can ride (operator chain + proxy catalogue matches). */
export async function sttModels(): Promise<{ models: string[]; default: string }> {
  const res = await fetch('/api/studio/stt-models', { credentials: 'same-origin' });
  if (!res.ok) throw new RpcError('Transcription is unavailable on this instance.');
  const body = await res.json();
  if (!Array.isArray(body?.models) || body.models.some((m: unknown) => typeof m !== 'string') || typeof body.default !== 'string') throw new RpcError('Invalid transcription model response.');
  return body;
}

export type ReflectPreset = { id: string; label: string; prompt: string };

/** Server-owned reflection presets + the operator's pinned reflection model. */
export async function reflectPresets(): Promise<{
  presets: ReflectPreset[];
  model: string | null;
  provider: string | null;
}> {
  const res = await fetch('/api/studio/reflect-presets', { credentials: 'same-origin' });
  if (!res.ok) throw new RpcError('Call reflection is unavailable on this instance.');
  const body = await res.json();
  if (!Array.isArray(body?.presets) || body.presets.some((p: any) => !p || typeof p.id !== 'string' || typeof p.label !== 'string' || typeof p.prompt !== 'string')) throw new RpcError('Invalid reflection preset response.');
  return { presets: body.presets, model: typeof body.model === 'string' ? body.model : null, provider: typeof body.provider === 'string' ? body.provider : null };
}

// ------------------------------------------------------------ suggestions

export type Suggestion = { text: string; count: number; reason?: string | null };

/** Habit-ranked prompt suggestions, learned from recent threads. */
export function listSuggestions(): Promise<Suggestion[]> {
  return fetch('/api/suggestions', { credentials: 'same-origin', signal: AbortSignal.timeout(6000) })
    .then((res) => (res.ok ? res.json() : { suggestions: [] }))
    .then((body) => body.suggestions ?? [])
    .catch(() => []);
}

// ------------------------------------------------------------------- ping

export type PingResult = { ok: boolean | null; ms: number | null; error?: string; note?: string };

/** Fire a 1-token completion at a model and report the round-trip. */
/** Physical gate command. `confirm` is the explicit intent the route insists on. */
export function openGate(gate: 'btzet' | 'shlomi'): Promise<{ status: string; gate: string }> {
  return post('/api/home/gate/open', { gate, confirm: true });
}

export function pingModel(choice: { id: string; provider: string | null }): Promise<PingResult> {
  return post<PingResult>('/api/ping', { id: choice.id, provider: choice.provider }, AbortSignal.timeout(65_000));
}

// ---------------------------------------------------------------- threads

/** One drawer row, whichever engine listed it. */
function threadSummary(thread: any): ThreadSummary {
  return {
    id: thread.id,
    title: (thread.name ?? '').trim() || (thread.preview ?? '').trim(),
    updatedAt: thread.updatedAt ?? 0,
    cwd: thread.cwd ?? null,
    tillerOwned: thread.tillerOwned === true,
    ...(thread.scheduled === true ? { scheduled: true } : {}),
  };
}

/** Drawer rows, and where older Hermes conversations continue (null: nothing older, or an older helm). */
export type ThreadListing = { rows: ThreadSummary[]; hermesCursor: string | null };

export async function listThreads(pageSize = 60): Promise<ThreadListing> {
  const result = await rpc<{ data?: any[]; hermesCursor?: unknown }>('thread/list', { pageSize, includeLaptopSessions: getShowLaptopSessions() }, AbortSignal.timeout(20_000));
  return {
    rows: (result?.data ?? []).map(threadSummary),
    hermesCursor: typeof result?.hermesCursor === 'string' && result.hermesCursor ? result.hermesCursor : null,
  };
}

/** The next page of older Hermes conversations, from a listing's `hermesCursor`. */
export async function listHermesThreads(cursor: string): Promise<ThreadListing> {
  const result = await rpc<{ data?: any[]; nextCursor?: unknown }>('thread/list', { engine: 'hermes', cursor }, AbortSignal.timeout(20_000));
  return {
    rows: (result?.data ?? []).map(threadSummary),
    hermesCursor: typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null,
  };
}

export type ThreadHistory = {
  authoritative?: boolean;
  items: TItem[];
  cwd: string | null;
  name: string | null;
  /** Claude session held live by another terminal — watch, don't write. */
  readOnly: boolean;
  routeLabel: string | null;
  queued: QueuedMessage[];
  terminal: TerminalInfo | null;
  transcriptVersion?: string;
  /** The helm's word on the run — undefined when its history cannot say. */
  running?: boolean;
  activeTurnId?: string | null;
  /** Wall-clock ms the running turn started, when the engine reports it. */
  turnStartedAt?: number | null;
  /** The model the thread runs, when the helm reports it. */
  model?: string | null;
  /** When the snapshot was asked for — live transitions after it outrank it. */
  requestedAt?: number;
};

const TERMINAL_TURN = new Set(['completed', 'failed', 'interrupted']);

function turnStart(turn: any): number | null {
  const at = Number(turn?.startedAt);
  if (!Number.isFinite(at) || at <= 0) return null;
  return at < 1e12 ? at * 1000 : at; // codex stamps unix seconds
}

/**
 * What a thread snapshot says about its run. An explicit `activeTurnId` /
 * `running` from the helm is the strongest word; a last turn still
 * `inProgress` is next. A history ending in a finished turn means idle —
 * except Claude's, which reports every turn completed, running or not, so
 * its history alone cannot prove the thread idle.
 */
export function threadRunStatus(thread: any): Pick<ThreadHistory, 'running' | 'activeTurnId' | 'turnStartedAt'> {
  const turns: any[] = Array.isArray(thread?.turns) ? thread.turns : [];
  const last = turns.at(-1);
  if (typeof thread?.activeTurnId === 'string' && thread.activeTurnId) {
    return { running: true, activeTurnId: thread.activeTurnId, turnStartedAt: turnStart(turns.find(t => t?.id === thread.activeTurnId)) };
  }
  if (thread?.running === true) {
    const live = turns.findLast(t => t?.status === 'inProgress');
    return { running: true, activeTurnId: typeof live?.id === 'string' ? live.id : null, turnStartedAt: turnStart(live) };
  }
  if (thread?.running === false || thread?.activeTurnId === null) return { running: false, activeTurnId: null };
  if (last?.status === 'inProgress') {
    return { running: true, activeTurnId: typeof last.id === 'string' ? last.id : null, turnStartedAt: turnStart(last) };
  }
  if (typeof thread?.id === 'string' && thread.id.startsWith('claude-')) return {};
  if (last && TERMINAL_TURN.has(last.status)) return { running: false, activeTurnId: null };
  return {};
}

function flatten(thread: any): ThreadHistory {
  const items: TItem[] = [];
  for (const turn of thread?.turns ?? []) {
    // Stamp each item with its turn so "fork from here" knows where to cut.
    for (const item of turn.items ?? []) items.push({ ...item, _turnId: turn.id, _turnStatus: turn.status });
    if (turn.status === 'interrupted') {
      items.push({ type: 'tiller/sys', id: `sys-${turn.id}`, kind: 'interrupted' });
    }
  }
  return {
    items,
    cwd: thread?.cwd ?? null,
    name: thread?.name ?? thread?.title ?? null,
    readOnly: thread?.readOnly === true,
    routeLabel: typeof thread?.routeLabel === 'string' ? thread.routeLabel : null,
    queued: Array.isArray(thread?.queued) ? thread.queued : [],
    terminal: thread?.terminal ?? null,
    ...(typeof thread?.rolloutVersion === 'string' ? { transcriptVersion: thread.rolloutVersion } : {}),
    ...threadRunStatus(thread),
    ...(thread?.authoritative === true ? { authoritative: true } : {}),
    ...(typeof thread?.model === 'string' && thread.model ? { model: thread.model } : {}),
  };
}

/**
 * Resume a thread and return its flattened history. `thread/resume` already
 * carries the full turn list, so no second `thread/read` round-trip — on a
 * five-figure-item thread each call costs ~20s of rollout loading, and one
 * is plenty. Turns that ended abnormally leave a synthetic marker so history
 * shows where a run was cut.
 */
export async function resumeThread(threadId: string): Promise<ThreadHistory> {
  const requestedAt = Date.now();
  const signal = AbortSignal.timeout(30_000);
  const resumed = await rpc<{ thread?: any }>('thread/resume', { threadId }, signal);
  const history = flatten(resumed?.thread);
  if (history.items.length > 0 || resumed?.thread) return { ...history, requestedAt };
  // Odd server build with an empty resume payload — fall back to a read.
  const read = await rpc<{ thread?: any }>('thread/read', { threadId, includeTurns: true }, signal);
  return { ...flatten(read?.thread), requestedAt };
}

// -------------------------------------------------------- claude sessions

export type ClaudeSession = {
  /** Tiller thread id (`claude-<sessionId>`) — feed it to openThread. */
  id: string;
  sessionId: string;
  title: string;
  cwd: string | null;
  updatedAt: number;
  size: number;
  /** Set when a terminal holds the session right now (read-only there). */
  live: { kind: string; state: string | null; name: string | null; wrapper?: string | null } | null;
  /** The live process is this very server — an ordinary tiller thread. */
  ours: boolean;
  detached?: boolean;
  /** Newer helms name the agent (tmux session / registry name); `title` is the fallback. */
  agentName?: string | null;
  agentStatus?: 'busy' | 'idle' | null;
  /** Unix seconds — when `agentStatus` last changed. */
  agentStatusAt?: number | null;
  /** What a session blocked on the owner waits for ("input needed", "dialog open"…). */
  waitingFor?: string | null;
  /** The last prompt the session received, as the helm saw it. */
  lastPrompt?: string | null;
  model?: string | null;
  /** The wrapper that launched it (fable/klaude/qlaude/…). */
  wrapper?: string | null;
  /** Unix seconds — when the agent process started. */
  startedAt?: number | null;
};

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);
/** Registry stamps arrive in ms, transcript stamps in s — normalise to unix seconds. */
const seconds = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
};

/**
 * The one parser for the sessions inventory — `GET /api/claude/sessions` and
 * the `tiller/sessions` push carry the very same body, so both paths must
 * read it identically. Unknown/extra fields pass through; the new optional
 * agent fields are typed loosely enough that an older helm (which omits them)
 * yields rows the sheet renders exactly as before.
 */
export function parseClaudeSessions(body: unknown): ClaudeSession[] {
  const rows = (body as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(rows)) return [];
  const out: ClaudeSession[] = [];
  for (const row of rows as any[]) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue;
    const live = row.live && typeof row.live === 'object' ? row.live : null;
    out.push({
      ...row,
      id: row.id,
      sessionId: typeof row.sessionId === 'string' ? row.sessionId : row.id,
      title: typeof row.title === 'string' ? row.title : '',
      cwd: typeof row.cwd === 'string' ? row.cwd : null,
      updatedAt: Number(row.updatedAt) || 0,
      size: Number(row.size) || 0,
      live,
      ours: row.ours === true,
      detached: row.detached === true,
      agentName: str(row.agentName),
      agentStatus: row.agentStatus === 'busy' || row.agentStatus === 'idle' ? row.agentStatus : null,
      agentStatusAt: seconds(row.agentStatusAt),
      waitingFor: str(row.waitingFor),
      lastPrompt: str(row.lastPrompt),
      model: str(row.model),
      wrapper: str(row.wrapper) ?? str(live?.wrapper),
      startedAt: seconds(row.startedAt),
    });
  }
  return out;
}

/** Every Claude Code session on the host machine, newest first. */
export function listClaudeSessions(limit = 40): Promise<ClaudeSession[]> {
  return fetch(`/api/claude/sessions?limit=${limit}`, { credentials: 'same-origin' })
    .then(async (res) => {
      const body = await res.json();
      if (!res.ok) throw new RpcError(body?.error || `Laptop sessions unavailable (${res.status}).`);
      return parseClaudeSessions(body);
    });
}

export function queueTurn(
  threadId: string,
  text: string,
  clientId: string,
): Promise<{ queued?: QueuedMessage }> {
  return rpc('turn/queue', {
    threadId,
    clientUserMessageId: clientId,
    input: [{ type: 'text', text, text_elements: [] }],
  });
}

export function cancelQueued(threadId: string, queueId: string): Promise<void> {
  return rpc('turn/queue/cancel', { threadId, queueId });
}

/** `clientId` lets a newer helm echo the injected row (`terminal-<clientId>`)
    so every client sees the send at once; an older helm ignores the field. */
export function sendToTerminal(threadId: string, text: string, clientId?: string): Promise<void> {
  return rpc('turn/terminal-send', {
    threadId,
    input: [{ type: 'text', text, text_elements: [] }],
    ...(clientId ? { clientId } : {}),
  });
}

/** Server-sequenced interrupt → settle → paste for a terminal-owned session.
    Older helms reject the method; the caller falls back to sequencing it. */
export function steerTerminal(
  threadId: string,
  text: string,
  clientId: string,
): Promise<{ terminal?: unknown; steered?: boolean }> {
  return rpc('turn/terminal-steer', { threadId, text, clientId });
}

// --------------------------------------------------------------------- fs

export async function readDirectory(path: string): Promise<DirEntry[]> {
  const result = await rpc<{ entries?: DirEntry[] }>('fs/readDirectory', { path });
  return result?.entries ?? [];
}

// -------------------------------------------------------------------- SSE

/** Server hello: `seq` is its newest event id; `lastSeq` the newest one this
    subscription had delivered before the connection (re)opened. `resync`
    means the helm restarted and the cursor named events that process never
    had — everything on screen must be re-read. */
export type StreamReady = {
  seq: number;
  lastSeq: number;
  reconnect: boolean;
  bootId: string | null;
  resync: boolean;
};

const RECONNECT_MIN_MS = 1500;
const RECONNECT_MAX_MS = 30_000;
/** The helm pings every 20 s; this long without any frame is a dead socket the browser has not noticed. */
export const STREAM_SILENCE_MS = 40_000;
/** Back from the background, a socket this quiet is not worth trusting. */
const RESUME_STALE_MS = 25_000;
/** Without pings, silence proves nothing: only a long absence earns a reconnect. */
const RESUME_AWAY_MS = 30_000;
const WATCHDOG_MS = 5_000;

/** This tab's presence id: opaque, `[A-Za-z0-9_-]{8,64}` as the helm expects. */
export function presenceClientId(): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `web-${random}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

/** Whether the helm restarted between two `ready` frames (pure, for tests). */
export function helmRestarted(
  previousBoot: string | null,
  ready: { seq: number; bootId: string | null; resync: boolean },
  cursor: number,
): boolean {
  if (ready.resync) return true;
  if (previousBoot !== null && ready.bootId !== null && ready.bootId !== previousBoot) return true;
  // An older helm says nothing; a counter that went backwards says it for it.
  return cursor > 0 && ready.seq < cursor;
}

/**
 * Subscribe to the codex event stream. EventSource reconnects on its own and
 * sends `Last-Event-ID`, so the server replays anything we missed rather than
 * leaving a hole in the transcript. A fatal response (401 after the cookie
 * lapsed, a 502 while the helm restarts) leaves it CLOSED for good, so those
 * are reopened by hand with backoff — carrying the cursor as a query param,
 * which a fresh EventSource would otherwise drop.
 *
 * The browser's own idea of "open" is not enough on a phone: a socket the OS
 * froze while the app slept still reads OPEN and delivers nothing. A helm
 * that pings is watched for silence; any helm is re-dialled at once when the
 * page comes back to the foreground or the network returns, instead of
 * waiting out a backoff that grows to thirty seconds.
 */
export function subscribe(
  onEvent: (event: StreamEvent) => void,
  onStatus: (up: boolean) => void,
  hooks: {
    onReady?: (ready: StreamReady) => void;
    /** Two dead connections in a row and no session cookie behind them. */
    onAuthLost?: () => void;
  } = {},
): () => void {
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = RECONNECT_MIN_MS;
  let failures = 0;
  let readies = 0;
  let lastSeq = 0;
  let openedAt = 0;
  let stopped = false;
  let lastFrameAt = Date.now();
  /** Set once this helm has pinged (or named its boot): only then is silence evidence. */
  let pings = false;
  let bootId: string | null = null;
  let hiddenAt = 0;
  // Presence (server presence.ts): the tab names itself on the stream and says
  // whether it can be seen. Any open stream used to count as the owner
  // watching, so a tab left in the background silenced every turn
  // notification on the phone.
  const presenceId = presenceClientId();
  const inView = () => typeof document === 'undefined' || document.visibilityState === 'visible';
  const reportPresence = () => {
    void post('/api/presence', { client: presenceId, visible: inView() }).catch(() => undefined);
  };

  const open = () => {
    if (stopped) return;
    timer = null;
    // What this URL claims stays with it through the browser's own reconnects.
    const claimed = inView();
    const query = new URLSearchParams({ client: presenceId, visible: claimed ? '1' : '0' });
    if (lastSeq) query.set('lastEventId', String(lastSeq));
    const url = `/api/events?${query}`;
    const next = new EventSource(url, { withCredentials: true });
    source = next;
    lastFrameAt = Date.now();
    // A replaced socket can still fire on its way out; only the current one speaks.
    const current = () => source === next;

    next.onopen = () => {
      if (!current()) return;
      delay = RECONNECT_MIN_MS;
      failures = 0;
      openedAt = lastSeq;
      lastFrameAt = Date.now();
      onStatus(true);
    };
    next.addEventListener('ping', () => {
      if (!current()) return;
      pings = true;
      lastFrameAt = Date.now();
      onStatus(true);
    });
    next.addEventListener('ready', (message) => {
      if (!current()) return;
      lastFrameAt = Date.now();
      let body: any = null;
      try {
        body = JSON.parse((message as MessageEvent).data);
      } catch {
        /* an older server says ready without a payload */
      }
      const seq = Number(body?.seq) || 0;
      const nextBoot = typeof body?.bootId === 'string' && body.bootId ? body.bootId : null;
      const resync = helmRestarted(bootId, { seq, bootId: nextBoot, resync: body?.resync === true }, openedAt);
      if (nextBoot) {
        bootId = nextBoot;
        pings = true; // a helm that names its boot pings too
      }
      // The new process counts from scratch: follow its counter, or every
      // event it sends would sit below the old cursor and never advance it.
      if (resync) lastSeq = seq;
      // A reconnect the browser made on its own carries the URL's old claim.
      if (inView() !== claimed) reportPresence();
      hooks.onReady?.({ seq, lastSeq: openedAt, reconnect: readies++ > 0, bootId: nextBoot, resync });
      onStatus(true);
    });
    next.onerror = () => {
      if (!current()) return;
      onStatus(false);
      if (next.readyState !== EventSource.CLOSED) return; // the browser retries on its own
      next.close();
      source = null;
      failures += 1;
      if (failures >= 2) {
        void sessionState()
          .then((state) => { if (state === 'unauthenticated' && !stopped) hooks.onAuthLost?.(); })
          .catch(() => undefined); // unreachable ≠ unauthenticated
      }
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    };
    next.onmessage = (message) => {
      if (!current()) return;
      lastFrameAt = Date.now();
      onStatus(true);
      const id = Number(message.lastEventId);
      if (id > lastSeq) lastSeq = id;
      try {
        onEvent(JSON.parse(message.data) as StreamEvent);
      } catch {
        /* a malformed frame must not tear down the stream */
      }
    };
  };

  /** Drop whatever socket there is and dial now, cursor intact, backoff reset. */
  const redial = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = null;
    const old = source;
    source = null;
    old?.close();
    delay = RECONNECT_MIN_MS;
    onStatus(false);
    open();
  };

  const watchdog = setInterval(() => {
    if (pings && source && Date.now() - lastFrameAt > STREAM_SILENCE_MS) redial();
  }, WATCHDOG_MS);

  const onVisibility = () => {
    reportPresence();
    if (document.visibilityState !== 'visible') {
      hiddenAt = Date.now();
      return;
    }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (!source || source.readyState === EventSource.CLOSED) {
      redial();
      return;
    }
    const silent = Date.now() - lastFrameAt;
    if (pings ? silent > RESUME_STALE_MS : away > RESUME_AWAY_MS) redial();
  };
  const onOnline = () => {
    // A network handoff kills sockets silently; only a frame seconds old proves this one survived.
    if (source?.readyState === EventSource.OPEN && Date.now() - lastFrameAt < WATCHDOG_MS) return;
    redial();
  };
  const hasDocument = typeof document !== 'undefined';
  const hasWindow = typeof window !== 'undefined';
  if (hasDocument) document.addEventListener('visibilitychange', onVisibility);
  if (hasWindow) window.addEventListener('online', onOnline);

  open();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    clearInterval(watchdog);
    if (hasDocument) document.removeEventListener('visibilitychange', onVisibility);
    if (hasWindow) window.removeEventListener('online', onOnline);
    source?.close();
  };
}
