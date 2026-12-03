import express, { type Express, type Request, type RequestHandler, type Response } from 'express';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { writeDurable, type ActionDef, type ActionService, type DeviceRow, type Principal, type RunOutcome } from './actions.js';
import type { HomeEvent } from './homeWatcher.js';
import { GATES, type GateId } from './palgate.js';

/**
 * SmartThings ST Schema (cloud-to-cloud) connector, behind TILLER_SMARTTHINGS=1. Tiller plays both
 * roles SmartThings expects of a partner cloud:
 * - the OAuth2 authorization server that links the owner's SmartThings account (authorize page gated
 *   by a one-time link code the owner's session mints, then code → token exchange);
 * - the ST Schema webhook (discovery, stateRefresh, command, grantCallbackAccess, integrationDeleted,
 *   interactionResult), which turns SmartThings commands into the same action runs every other
 *   automation uses (actions.ts), as a `smartthings` principal with its own rate limit and audit.
 * Proactive state callbacks go to the per-link callback URLs SmartThings hands over in
 * grantCallbackAccess, authenticated with the SmartThings-issued client id/secret.
 *
 * Shapes follow developer.smartthings.com/docs/devices/cloud-connected/interaction-types and the
 * official st-schema-nodejs SDK (see docs/ops/AUTOMATION-ACTIONS.md for sources).
 */

/** The documented account-linking redirects (auth-server docs); register all three in the connector. */
export const ST_REDIRECT_URIS = [
  'https://c2c-us.smartthings.com/oauth/callback',
  'https://c2c-eu.smartthings.com/oauth/callback',
  'https://c2c-ap.smartthings.com/oauth/callback',
];
/**
 * Which region serves an Israeli account is not documented, so any SmartThings c2c host's
 * /oauth/callback is accepted (still only SmartThings, https, no query): a region host outside the
 * three above must not break linking. The first link logs the host it used.
 */
export function stRedirect(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^c2c-[a-z0-9-]+\.smartthings\.com$/.test(url.hostname) && url.pathname === '/oauth/callback'
      && !url.search && !url.hash && !url.port && !url.username && !url.password;
  } catch { return false; }
}
const ACCESS_TTL_MS = 24 * 3600_000;
const CODE_TTL_MS = 5 * 60_000;
const LINK_TTL_MS = 10 * 60_000;
const MAX_GRANTS = 5;
const LINK_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SCHEMA = { schema: 'st-schema', version: '1.0' } as const;

// ------------------------------------------------------------------ devices

export type StDevice = {
  externalDeviceId: string;
  friendlyName: string;
  handler: 'c2c-switch' | 'c2c-shade-2' | 'c2c-stateless-button' | 'c2c-scenes';
  model: string;
  categories?: string[];
  /** `capability:command` → action id. */
  commands: Record<string, string>;
  source: { kind: 'gang'; deviceId: string; code: string } | { kind: 'curtain'; deviceId: string } | { kind: 'ac' } | { kind: 'momentary' };
};

/**
 * What SmartThings sees, derived from the action catalog (so from the live inventory): each light or
 * switch gang with on/off actions becomes a c2c-switch, each curtain a c2c-shade-2, plus the AC, "All
 * lights off" as a scene and, only for a link the owner allowed to open them, the gates as push
 * buttons. The TV is left out: Samsung TVs join SmartThings natively.
 */
export function stDevices(defs: ActionDef[], gates: boolean): StDevice[] {
  const byId = new Map(defs.map(def => [def.id, def]));
  const out: StDevice[] = [];
  const stepOf = (def: ActionDef | undefined) => def?.plan.type === 'tuya' && def.plan.steps.length === 1 ? def.plan.steps[0] : null;
  for (const def of defs) {
    const pair = /^(light|switch)\.([a-z0-9-]+)\.on$/.exec(def.id);
    if (pair) {
      const base = `${pair[1]}.${pair[2]}`, off = byId.get(`${base}.off`), step = stepOf(def);
      if (!off || !step) continue;
      out.push({ externalDeviceId: base, friendlyName: def.label.replace(/ on$/, ''), handler: 'c2c-switch', model: 'Switch gang',
        categories: [pair[1] === 'light' ? 'light' : 'switch'], commands: { 'st.switch:on': def.id, 'st.switch:off': off.id },
        source: { kind: 'gang', deviceId: step.deviceId, code: step.code } });
      continue;
    }
    const shade = /^curtain\.([a-z0-9-]+)\.open$/.exec(def.id);
    if (shade) {
      const base = `curtain.${shade[1]}`, close = byId.get(`${base}.close`), stop = byId.get(`${base}.stop`), step = stepOf(def);
      if (!close || !stop || !step) continue;
      out.push({ externalDeviceId: base, friendlyName: def.label.replace(/ open$/, ''), handler: 'c2c-shade-2', model: 'Curtain switch',
        commands: { 'st.windowShade:open': def.id, 'st.windowShade:close': close.id, 'st.windowShade:pause': stop.id }, source: { kind: 'curtain', deviceId: step.deviceId } });
    }
  }
  if (byId.has('ac.on') && byId.has('ac.off')) {
    out.push({ externalDeviceId: 'ac', friendlyName: 'Living room AC', handler: 'c2c-switch', model: 'IR air conditioner',
      commands: { 'st.switch:on': 'ac.on', 'st.switch:off': 'ac.off' }, source: { kind: 'ac' } });
  }
  if (byId.has('lights.all.off')) {
    out.push({ externalDeviceId: 'lights.all.off', friendlyName: 'All lights off', handler: 'c2c-scenes', model: 'Tiller action',
      commands: { 'st.momentary:push': 'lights.all.off' }, source: { kind: 'momentary' } });
  }
  if (gates) {
    for (const gate of Object.keys(GATES) as GateId[]) {
      const def = byId.get(`gate.${gate}`);
      if (def) out.push({ externalDeviceId: def.id, friendlyName: def.label, handler: 'c2c-stateless-button', model: 'PalGate (open only)',
        commands: { 'st.momentary:push': def.id }, source: { kind: 'momentary' } });
    }
  }
  return out;
}

type StState = { component: 'main'; capability: string; attribute: string; value: unknown; timestamp?: number };
type DeviceStateRow = { externalDeviceId: string; states: StState[]; deviceError?: { errorEnum: string; detail: string }[] };
const state = (capability: string, attribute: string, value: unknown, timestamp?: number): StState =>
  ({ component: 'main', capability, attribute, value, ...(timestamp ? { timestamp } : {}) });

// ------------------------------------------------------------------ store

type Grant = {
  id: string; createdAt: number; gates: boolean; lastUsedAt: number | null;
  accessHash: string; accessExpiresAt: number; refreshHash: string;
  callback: { accessToken: string; refreshToken: string; expiresAt: number; oauthToken: string; stateCallback: string } | null;
};
type Stored = { version: 1; oauthClient: { id: string; secret: string }; stClient: { id: string; secret: string } | null; grants: Grant[] };

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}
/** Callback URLs come inside a request body: only SmartThings' own HTTPS hosts are ever called. */
export function smartThingsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.smartthings\.com$/.test(url.hostname) && !url.username && !url.password && !url.port ? url.toString() : null;
  } catch { return null; }
}

export class SmartThingsStore {
  private value: Stored;
  constructor(private readonly file: string, private readonly now: () => number = Date.now) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Stored;
      if (raw?.version !== 1 || !raw.oauthClient?.id || !Array.isArray(raw.grants)) throw new Error('Unsupported SmartThings state.');
      this.value = raw;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // The client credentials SmartThings will present to our token endpoint: generated once, shown to the owner session.
      this.value = { version: 1, oauthClient: { id: `tiller-st-${randomBytes(6).toString('hex')}`, secret: randomBytes(32).toString('base64url') }, stClient: null, grants: [] };
      this.save();
    }
  }
  save(): void { writeDurable(this.file, this.value); }
  get oauthClient() { return this.value.oauthClient; }
  get stClient() { return this.value.stClient; }
  setStClient(id: string, secret: string): void { this.value.stClient = { id, secret }; this.save(); }
  grants(): readonly Grant[] { return this.value.grants; }
  issue(gates: boolean): { grant: Grant; access: string; refresh: string } {
    const access = `stA.${randomBytes(32).toString('base64url')}`;
    const refresh = `stR.${randomBytes(32).toString('base64url')}`;
    const grant: Grant = { id: randomUUID(), createdAt: this.now(), gates, lastUsedAt: null, accessHash: sha(access), accessExpiresAt: this.now() + ACCESS_TTL_MS,
      refreshHash: sha(refresh), callback: null };
    this.value.grants = [...this.value.grants, grant].slice(-MAX_GRANTS);
    this.save();
    return { grant, access, refresh };
  }
  refresh(refreshToken: string): { grant: Grant; access: string; refresh: string } | null {
    const grant = this.value.grants.find(row => row.refreshHash === sha(refreshToken));
    if (!grant) return null;
    const access = `stA.${randomBytes(32).toString('base64url')}`;
    const refresh = `stR.${randomBytes(32).toString('base64url')}`;
    Object.assign(grant, { accessHash: sha(access), accessExpiresAt: this.now() + ACCESS_TTL_MS, refreshHash: sha(refresh) });
    this.save();
    return { grant, access, refresh };
  }
  /** `allowExpired`: an unlink must never be refused for a stale token. */
  byAccess(token: unknown, allowExpired = false): { grant: Grant | null; expired: boolean } {
    if (typeof token !== 'string' || !token.startsWith('stA.')) return { grant: null, expired: false };
    const grant = this.value.grants.find(row => row.accessHash === sha(token)) ?? null;
    if (!grant) return { grant: null, expired: false };
    if (grant.accessExpiresAt <= this.now() && !allowExpired) return { grant: null, expired: true };
    grant.lastUsedAt = this.now();
    return { grant, expired: false };
  }
  setCallback(id: string, callback: Grant['callback']): void {
    const grant = this.value.grants.find(row => row.id === id);
    if (grant) { grant.callback = callback; this.save(); }
  }
  remove(id: string): boolean {
    const before = this.value.grants.length;
    this.value.grants = this.value.grants.filter(row => row.id !== id);
    if (this.value.grants.length !== before) { this.save(); return true; }
    return false;
  }
}

// ------------------------------------------------------------------ connector

export type SmartThingsOptions = {
  stateDir: string;
  service: ActionService;
  isSession: (req: Request) => boolean;
  /** Where SmartThings reaches this helm, e.g. https://tiller.example.invalid (TILLER_PUBLIC_URL). */
  publicUrl: (req: Request) => string;
  fetcher?: typeof fetch;
  now?: () => number;
  /** Subscribe to the helm's live home events (index.ts: the in-process SSE mirror). */
  onHomeEvents?: (listener: (events: HomeEvent[]) => void) => void;
};

/**
 * The action run id for one command of one SmartThings request. SmartThings sends every request with
 * a UUID requestId and may send a slow one again; deriving the run id from it makes that retry replay
 * the first run (actions.ts idempotency) instead of pushing the gate a second time.
 */
export function stRunId(requestId: string, externalDeviceId: string, command: string): string {
  return `st-${createHash('sha256').update(`${requestId}\u0000${externalDeviceId}\u0000${command}`).digest('hex').slice(0, 40)}`;
}

/** Unauthenticated interactionResult reports are logged at most this often (the webhook is public). */
const RESULT_LOGS_PER_MINUTE = 5;

export function stPrincipal(grant: Pick<Grant, 'id' | 'gates'>): Principal {
  return { kind: 'smartthings', id: `smartthings:${grant.id.slice(0, 8)}`, label: 'SmartThings', source: 'smartthings',
    gates: grant.gates ? ['btzet', 'shlomi', 'trio'] : [], kinds: null, nearHome: 'off', gateBudgetPerHour: 6, notifyOnGate: true, trustsReportedLocation: false };
}

export class SmartThingsConnector {
  readonly store: SmartThingsStore;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly links = new Map<string, { gates: boolean; expiresAt: number }>();
  private readonly codes = new Map<string, { gates: boolean; clientId: string; redirectUri: string; expiresAt: number }>();
  private failures: number[] = [];
  private resultLogs: number[] = [];
  /** What SmartThings was last told about each shade (the curtains do not report a position). */
  private readonly shades = new Map<string, string>();

  constructor(private readonly options: SmartThingsOptions) {
    this.now = options.now ?? Date.now;
    this.fetcher = options.fetcher ?? fetch;
    this.store = new SmartThingsStore(path.join(options.stateDir, 'smartthings.json'), this.now);
    options.onHomeEvents?.(events => { void this.homeEvents(events); });
  }

  // ---------------------------------------------------------------- linking

  /** A one-time code the owner types on the authorize page; their session minted it, so the link is theirs. */
  mintLinkCode(gates: boolean): { code: string; expiresAt: number } {
    const bytes = randomBytes(8);
    const raw = [...bytes].map(byte => LINK_ALPHABET[byte % LINK_ALPHABET.length]).join('');
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    const expiresAt = this.now() + LINK_TTL_MS;
    this.links.set(sha(raw), { gates, expiresAt });
    return { code, expiresAt };
  }

  private takeLinkCode(input: unknown): { gates: boolean } | null {
    const now = this.now();
    for (const [key, link] of this.links) if (link.expiresAt <= now) this.links.delete(key);
    const raw = typeof input === 'string' ? input.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
    const link = raw.length === 8 ? this.links.get(sha(raw)) : undefined;
    if (link) { this.links.delete(sha(raw)); return link; }
    // Guessing: ten misses in ten minutes burn every outstanding code.
    this.failures = [...this.failures.filter(at => now - at < 10 * 60_000), now];
    if (this.failures.length >= 10) { this.links.clear(); this.failures = []; }
    return null;
  }

  private clientOk(req: Request): boolean {
    let id = typeof req.body?.client_id === 'string' ? req.body.client_id : '';
    let secret = typeof req.body?.client_secret === 'string' ? req.body.client_secret : '';
    const header = req.get('authorization') ?? '';
    if (header.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      // A malformed %-escape is a bad client credential (401), not a server error.
      if (colon > 0) {
        try { id = decodeURIComponent(decoded.slice(0, colon)); secret = decodeURIComponent(decoded.slice(colon + 1)); } catch { return false; }
      }
    }
    const client = this.store.oauthClient;
    return sameSecret(id, client.id) && sameSecret(secret, client.secret);
  }

  authorizePage(query: Record<string, unknown>, message: string | null = null): { status: number; html: string } {
    const clientId = String(query.client_id ?? ''), redirectUri = String(query.redirect_uri ?? ''), stateValue = String(query.state ?? '');
    if (!sameSecret(clientId, this.store.oauthClient.id) || !stRedirect(redirectUri) || (query.response_type ?? 'code') !== 'code') {
      return { status: 400, html: page('Link refused', '<p>This link request does not come from the Tiller connector configured on this helm.</p>') };
    }
    const hidden = [['client_id', clientId], ['redirect_uri', redirectUri], ['state', stateValue]]
      .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`).join('');
    return { status: message ? 401 : 200, html: page('Link SmartThings to Tiller', `
      <p>Open Tiller › Settings › Actions › SmartThings on your phone and tap <b>Link code</b>, then type the code here.</p>
      ${message ? `<p class="err">${escapeHtml(message)}</p>` : ''}
      <form method="post" action="authorize">${hidden}
        <input name="link_code" autocomplete="one-time-code" autocapitalize="characters" placeholder="XXXX-XXXX" required>
        <button type="submit">Allow SmartThings</button>
      </form>
      <p class="fine">SmartThings will be able to switch the lights, curtains and AC Tiller lists. Gates only if the code was made with “allow gates”.</p>`) };
  }

  /** POST from the authorize form: a valid link code turns into a one-use authorization code. */
  authorize(body: Record<string, unknown>): { redirect: string } | { status: number; html: string } {
    const checked = this.authorizePage(body);
    if (checked.status === 400) return checked;
    const link = this.takeLinkCode(body.link_code);
    if (!link) return this.authorizePage(body, 'That code is wrong or expired. Make a new one in Tiller.');
    const code = randomBytes(32).toString('base64url');
    console.log(`[smartthings] account link authorized via ${new URL(String(body.redirect_uri)).hostname} (gates ${link.gates ? 'allowed' : 'not allowed'})`);
    this.codes.set(sha(code), { gates: link.gates, clientId: String(body.client_id), redirectUri: String(body.redirect_uri), expiresAt: this.now() + CODE_TTL_MS });
    const target = new URL(String(body.redirect_uri));
    target.searchParams.set('code', code);
    if (body.state) target.searchParams.set('state', String(body.state));
    return { redirect: target.toString() };
  }

  /** RFC 6749 token endpoint (client_secret_post or _basic): authorization_code and refresh_token. */
  token(req: Request): { status: number; body: Record<string, unknown> } {
    if (!this.clientOk(req)) return { status: 401, body: { error: 'invalid_client' } };
    const grantType = req.body?.grant_type;
    if (grantType === 'authorization_code') {
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      const entry = this.codes.get(sha(code));
      this.codes.delete(sha(code));
      if (!entry || entry.expiresAt <= this.now() || (req.body?.redirect_uri && req.body.redirect_uri !== entry.redirectUri)) return { status: 400, body: { error: 'invalid_grant' } };
      const issued = this.store.issue(entry.gates);
      this.audit('link', `linked SmartThings (gates ${entry.gates ? 'allowed' : 'not allowed'})`, issued.grant);
      return { status: 200, body: { access_token: issued.access, refresh_token: issued.refresh, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000 } };
    }
    if (grantType === 'refresh_token') {
      const rotated = typeof req.body?.refresh_token === 'string' ? this.store.refresh(req.body.refresh_token) : null;
      if (!rotated) return { status: 400, body: { error: 'invalid_grant' } };
      return { status: 200, body: { access_token: rotated.access, refresh_token: rotated.refresh, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000 } };
    }
    return { status: 400, body: { error: 'unsupported_grant_type' } };
  }

  private audit(actionId: string, detail: string, grant?: Pick<Grant, 'id'>): void {
    this.options.service.audit.record({ at: this.now(), requestId: '-', actionId: `smartthings.${actionId}`, kind: 'admin', principal: grant ? `smartthings:${grant.id.slice(0, 8)}` : 'smartthings',
      label: 'SmartThings', source: 'smartthings', outcome: 'ok', http: 200, detail, ms: 0 });
  }

  // ---------------------------------------------------------------- webhook

  async interaction(body: Record<string, any>): Promise<{ status: number; body?: unknown }> {
    const headers = body?.headers ?? {};
    const type = String(headers.interactionType ?? '');
    const requestId = typeof headers.requestId === 'string' ? headers.requestId.slice(0, 128) : randomUUID();
    const reply = (interactionType: string, extra: Record<string, unknown> = {}) => ({ headers: { ...SCHEMA, interactionType, requestId }, ...extra });
    const globalError = (status: number, interactionType: string, errorEnum: string, detail: string) =>
      ({ status, body: reply(interactionType, { globalError: { errorEnum, detail } }) });
    if (headers.schema !== 'st-schema') return globalError(400, 'interactionResult', 'BAD-REQUEST', 'Not an ST Schema request.');
    if (type === 'interactionResult') {
      // SmartThings reporting a problem with one of our responses; it may carry no token at all, so
      // anyone can send one: log a few a minute, not one line per request.
      const now = this.now();
      this.resultLogs = this.resultLogs.filter(at => now - at < 60_000);
      if (this.resultLogs.length < RESULT_LOGS_PER_MINUTE) {
        this.resultLogs.push(now);
        console.warn(`[smartthings] interactionResult for ${String(body.originatingInteractionType ?? '?').slice(0, 40)}: ${JSON.stringify(body.globalError ?? body.deviceState ?? {}).slice(0, 300)}`);
      }
      return { status: 200, body: reply('interactionResult') };
    }
    const { grant, expired } = this.store.byAccess(body?.authentication?.token, type === 'integrationDeleted');
    const responseType = type.replace(/Request$/, 'Response');
    if (!grant) return globalError(401, responseType || 'interactionResult', expired ? 'TOKEN-EXPIRED' : 'INVALID-TOKEN', expired ? 'Access token expired.' : 'Unknown access token.');
    switch (type) {
      case 'discoveryRequest':
        return { status: 200, body: reply('discoveryResponse', {
          ...(this.store.stClient && !grant.callback ? { requestGrantCallbackAccess: true } : {}),
          devices: stDevices(await this.defs(), grant.gates).map(device => ({
            externalDeviceId: device.externalDeviceId, friendlyName: device.friendlyName,
            manufacturerInfo: { manufacturerName: 'Tiller', modelName: device.model, hwVersion: '1', swVersion: '1' },
            deviceContext: { roomName: 'Home', groups: ['Tiller'], ...(device.categories ? { categories: device.categories } : {}) },
            deviceHandlerType: device.handler,
          })),
        }) };
      case 'stateRefreshRequest': {
        const wanted = Array.isArray(body.devices) ? new Set(body.devices.map((row: { externalDeviceId?: unknown }) => String(row?.externalDeviceId ?? ''))) : null;
        return { status: 200, body: reply('stateRefreshResponse', { deviceState: await this.states(grant, wanted) }) };
      }
      case 'commandRequest':
        return { status: 200, body: reply('commandResponse', { deviceState: await this.commands(grant, Array.isArray(body.devices) ? body.devices : [], requestId) }) };
      case 'grantCallbackAccess':
        return this.grantCallback(grant, body, reply);
      case 'integrationDeleted':
        this.store.remove(grant.id);
        this.audit('unlink', 'SmartThings removed the integration', grant);
        return { status: 204 };
      default:
        return globalError(400, responseType || 'interactionResult', 'INVALID-INTERACTION-TYPE', `Unsupported interaction ${type.slice(0, 40)}.`);
    }
  }

  /** The catalog this connector maps from; the last one is kept for live events. */
  private async defs(): Promise<ActionDef[]> {
    this.lastDefs = await this.options.service.defs(3_000);
    return this.lastDefs;
  }
  private lastDefs: ActionDef[] = [];

  private async states(grant: Grant, wanted: Set<string> | null): Promise<DeviceStateRow[]> {
    const inventory = await this.options.service.inventory(3_000);
    // Rows from a remembered list carry no live state: report health only, not a guess.
    const rows = inventory.devices.ok && !inventory.devices.remembered ? new Map(inventory.devices.rows.map(row => [row.id, row])) : null;
    return stDevices(await this.defs(), grant.gates).filter(device => !wanted || wanted.has(device.externalDeviceId)).map(device => this.stateOf(device, rows, inventory.ac));
  }

  private stateOf(device: StDevice, rows: Map<string, DeviceRow> | null, ac: { ok: boolean; power?: string }): DeviceStateRow {
    const health = (online: boolean) => state('st.healthCheck', 'healthStatus', online ? 'online' : 'offline');
    const offline = (detail: string): DeviceStateRow => ({ externalDeviceId: device.externalDeviceId, states: [health(false)], deviceError: [{ errorEnum: 'DEVICE-OFFLINE', detail }] });
    switch (device.source.kind) {
      case 'gang': {
        const row = rows?.get(device.source.deviceId);
        if (rows && (!row || row.online === false || row.controllable === false)) return offline(row?.reasonText?.slice(0, 200) || 'The home LAN cannot reach this switch right now.');
        const value = row?.status?.[device.source.code];
        return { externalDeviceId: device.externalDeviceId, states: [health(true), ...(typeof value === 'boolean' ? [state('st.switch', 'switch', value ? 'on' : 'off')] : [])] };
      }
      case 'curtain': {
        const row = rows?.get(device.source.deviceId);
        if (rows && (!row || row.online === false || row.controllable === false)) return offline(row?.reasonText?.slice(0, 200) || 'The home LAN cannot reach this curtain right now.');
        return { externalDeviceId: device.externalDeviceId, states: [health(true),
          state('st.windowShade', 'windowShade', this.shades.get(device.externalDeviceId) ?? 'unknown'),
          state('st.windowShade', 'supportedWindowShadeCommands', ['open', 'close', 'pause'])] };
      }
      case 'ac':
        if (!ac.ok) return offline('AC control is unavailable (home bridge or IR blaster).');
        return { externalDeviceId: device.externalDeviceId, states: [health(true), ...(ac.power === 'on' || ac.power === 'off' ? [state('st.switch', 'switch', ac.power)] : [])] };
      case 'momentary':
        return { externalDeviceId: device.externalDeviceId, states: [health(true)] };
    }
  }

  /** Each command runs as an action; SmartThings wants an answer within ~5 s, so a slow run answers optimistically and calls back. */
  private async commands(grant: Grant, devices: Record<string, any>[], requestId: string): Promise<DeviceStateRow[]> {
    const known = new Map(stDevices(await this.defs(), grant.gates).map(device => [device.externalDeviceId, device]));
    const principal = stPrincipal(grant);
    return Promise.all(devices.slice(0, 50).map(async (row): Promise<DeviceStateRow> => {
      const id = String(row?.externalDeviceId ?? '');
      const device = known.get(id);
      if (!device) return { externalDeviceId: id, states: [], deviceError: [{ errorEnum: 'DEVICE-DELETED', detail: 'Tiller does not offer this device to this link.' }] };
      const states: StState[] = [];
      const errors: { errorEnum: string; detail: string }[] = [];
      for (const command of (Array.isArray(row.commands) ? row.commands : []).slice(0, 5)) {
        const key = `${String(command?.capability ?? '')}:${String(command?.command ?? '')}`;
        if (key === 'st.refresh:refresh') continue;
        const actionId = device.commands[key];
        if (!actionId) { errors.push({ errorEnum: 'CAPABILITY-NOT-SUPPORTED', detail: `${key} is not supported here.` }); continue; }
        const outcome: RunOutcome = await this.options.service.run(principal, actionId, { confirm: true, requestId: stRunId(requestId, id, key), waitMs: 4_000 });
        if (outcome.status === 'running' || outcome.ok) {
          const optimistic = this.optimistic(device, key);
          if (optimistic) states.push(optimistic);
          if (outcome.status === 'running') void this.settle(grant, device, outcome.requestId, principal);
        } else {
          errors.push({ errorEnum: outcome.http === 403 || outcome.http === 400 ? 'CAPABILITY-NOT-SUPPORTED' : outcome.http === 429 ? 'RESOURCE-CONSTRAINT-VIOLATION' : 'DEVICE-UNAVAILABLE',
            detail: (outcome.detail ?? 'failed').slice(0, 200) });
        }
      }
      const current = this.stateOf(device, null, { ok: true });
      const merged = [...current.states.filter(existing => !states.some(next => next.capability === existing.capability && next.attribute === existing.attribute)), ...states];
      return { externalDeviceId: id, states: merged, ...(errors.length ? { deviceError: errors } : {}) };
    }));
  }

  private optimistic(device: StDevice, key: string): StState | null {
    const now = this.now();
    if (key === 'st.switch:on' || key === 'st.switch:off') return state('st.switch', 'switch', key.endsWith(':on') ? 'on' : 'off', now);
    if (key.startsWith('st.windowShade:')) {
      const value = key.endsWith(':open') ? 'open' : key.endsWith(':close') ? 'closed' : 'partially open';
      this.shades.set(device.externalDeviceId, value);
      return state('st.windowShade', 'windowShade', value, now);
    }
    return null;
  }

  /** A run that outlived the response: tell SmartThings how it ended once it does. */
  private async settle(grant: Grant, device: StDevice, requestId: string, principal: Principal): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 3_000).unref?.());
      const found = this.options.service.lookup(principal, requestId);
      if (found && found !== 'running') {
        if (!found.ok) await this.callback(grant, [{ externalDeviceId: device.externalDeviceId, states: [state('st.healthCheck', 'healthStatus', 'online')],
          deviceError: [{ errorEnum: 'DEVICE-UNAVAILABLE', detail: (found.detail ?? 'failed').slice(0, 200) }] }]);
        return;
      }
    }
  }

  private async grantCallback(grant: Grant, body: Record<string, any>, reply: (type: string, extra?: Record<string, unknown>) => unknown): Promise<{ status: number; body: unknown }> {
    const client = this.store.stClient;
    const auth = body.callbackAuthentication ?? {};
    const oauthToken = smartThingsUrl(body.callbackUrls?.oauthToken);
    const stateCallback = smartThingsUrl(body.callbackUrls?.stateCallback);
    if (!client || typeof auth.code !== 'string' || !oauthToken || !stateCallback) {
      return { status: 400, body: reply('grantCallbackAccess', { globalError: { errorEnum: 'BAD-REQUEST', detail: client ? 'Missing callback code or URLs.' : 'The SmartThings client id/secret is not configured on this helm yet.' } }) };
    }
    if (typeof auth.clientId === 'string' && !sameSecret(auth.clientId, client.id)) {
      return { status: 400, body: reply('grantCallbackAccess', { globalError: { errorEnum: 'INVALID-CLIENT', detail: 'Callback client id does not match this connector.' } }) };
    }
    const tokens = await this.exchange(oauthToken, { grantType: 'authorization_code', code: auth.code, clientId: client.id, clientSecret: client.secret }, 'accessTokenRequest');
    if (!tokens) return { status: 502, body: reply('grantCallbackAccess', { globalError: { errorEnum: 'INVALID-CODE', detail: 'SmartThings did not issue callback tokens.' } }) };
    this.store.setCallback(grant.id, { ...tokens, oauthToken, stateCallback });
    this.audit('callbacks', 'callback access granted', grant);
    return { status: 200, body: reply('grantCallbackAccess') };
  }

  private async exchange(url: string, callbackAuthentication: Record<string, string>, interactionType: 'accessTokenRequest' | 'refreshAccessTokens') {
    try {
      const response = await this.fetcher(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ headers: { ...SCHEMA, interactionType, requestId: randomUUID() }, callbackAuthentication }) });
      const answer = await response.json().catch(() => ({})) as { callbackAuthentication?: Record<string, unknown> };
      const auth = answer.callbackAuthentication;
      if (!response.ok || typeof auth?.accessToken !== 'string' || typeof auth.refreshToken !== 'string') return null;
      return { accessToken: auth.accessToken, refreshToken: auth.refreshToken, expiresAt: this.now() + (Number(auth.expiresIn) || 86_400) * 1000 };
    } catch { return null; }
  }

  /** Proactive state for one link; refreshes the callback token once on 401, forgets the link on INTEGRATION-DELETED. */
  async callback(grant: Grant, deviceState: DeviceStateRow[]): Promise<boolean> {
    const client = this.store.stClient;
    if (!grant.callback || !client || !deviceState.length) return false;
    const send = async (token: string) => this.fetcher(grant.callback!.stateCallback, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ headers: { ...SCHEMA, interactionType: 'stateCallback', requestId: randomUUID() }, authentication: { tokenType: 'Bearer', token }, deviceState }) });
    try {
      let response = await send(grant.callback.accessToken);
      if (response.status === 401) {
        const tokens = await this.exchange(grant.callback.oauthToken, { grantType: 'refresh_token', refreshToken: grant.callback.refreshToken, clientId: client.id, clientSecret: client.secret }, 'refreshAccessTokens');
        if (!tokens) return false;
        this.store.setCallback(grant.id, { ...grant.callback, ...tokens });
        response = await send(tokens.accessToken);
      }
      const answer = await response.json().catch(() => null) as { globalError?: { errorEnum?: string } } | null;
      if (answer?.globalError?.errorEnum === 'INTEGRATION-DELETED') { this.store.remove(grant.id); return false; }
      return response.ok;
    } catch { return false; }
  }

  /** Live LAN reports → stateCallback for every linked SmartThings account that granted callbacks. */
  async homeEvents(events: HomeEvent[]): Promise<void> {
    const grants = this.store.grants().filter(grant => grant.callback);
    if (!grants.length || !Array.isArray(events)) return;
    if (!this.lastDefs.length) await this.defs().catch(() => []);
    const byGang = new Map(stDevices(this.lastDefs, false).flatMap(device => device.source.kind === 'gang'
      ? [[`${device.source.deviceId}:${device.source.code}`, device.externalDeviceId] as const] : []));
    const latest = new Map<string, StState>();
    for (const event of events) {
      const id = byGang.get(`${event?.deviceId}:${event?.code}`);
      if (id && typeof event.value === 'boolean') latest.set(id, state('st.switch', 'switch', event.value ? 'on' : 'off', Number(event.ts) || this.now()));
    }
    if (!latest.size) return;
    const deviceState = [...latest].map(([externalDeviceId, row]) => ({ externalDeviceId, states: [row] }));
    await Promise.all(grants.map(grant => this.callback(grant, deviceState)));
  }
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>
<style>body{font:16px system-ui,sans-serif;background:#000;color:#eee;max-width:28rem;margin:3rem auto;padding:0 1.2rem}
input{font:inherit;font-size:1.4rem;letter-spacing:.2em;width:100%;padding:.6rem;margin:.8rem 0;background:#111;color:#fff;border:1px solid #333;border-radius:8px;text-transform:uppercase}
button{font:inherit;padding:.7rem 1.2rem;border-radius:8px;border:0;background:#2a6;color:#fff}.err{color:#f77}.fine{color:#888;font-size:.85rem}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}

// ------------------------------------------------------------------ routes

/**
 * Mounted only with TILLER_SMARTTHINGS=1 on a non-isolated helm. The OAuth and webhook routes are
 * public by nature (SmartThings calls them) and authenticate with the link code, the OAuth client
 * secret and the issued tokens; everything about setup is owner-session only.
 */
export function registerSmartThings(app: Express, options: SmartThingsOptions): SmartThingsConnector {
  const connector = new SmartThingsConnector(options);
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  const sessionOnly: RequestHandler = (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!options.isSession(req)) { res.status(401).json({ error: 'Unauthorized' }); return; }
    next();
  };
  const html = (res: Response, status: number, body: string) => {
    res.status(status).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' }).send(body);
  };

  app.get('/api/smartthings/oauth/authorize', (req, res) => { const { status, html: body } = connector.authorizePage(req.query as Record<string, unknown>); html(res, status, body); });
  app.post('/api/smartthings/oauth/authorize', form, (req, res) => {
    const result = connector.authorize((req.body ?? {}) as Record<string, unknown>);
    if ('redirect' in result) { res.set('Cache-Control', 'no-store').redirect(302, result.redirect); return; }
    html(res, result.status, result.html);
  });
  app.post('/api/smartthings/oauth/token', form, (req, res) => {
    const { status, body } = connector.token(req);
    res.status(status).set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' }).json(body);
  });
  app.post('/api/smartthings/schema', async (req, res) => {
    try {
      const { status, body } = await connector.interaction((req.body ?? {}) as Record<string, any>);
      if (status === 204 || body === undefined) { res.status(204).end(); return; }
      res.status(status).json(body);
    } catch (error) {
      console.error(`[smartthings] interaction failed: ${(error as Error).message}`);
      res.status(500).json({ headers: { ...SCHEMA, interactionType: 'interactionResult', requestId: randomUUID() }, globalError: { errorEnum: 'BAD-REQUEST', detail: 'Connector error.' } });
    }
  });

  app.get('/api/smartthings/setup', sessionOnly, (req, res) => {
    const base = options.publicUrl(req).replace(/\/$/, '');
    res.json({
      webhookUrl: `${base}/api/smartthings/schema`,
      authorizeUrl: `${base}/api/smartthings/oauth/authorize`,
      tokenUrl: `${base}/api/smartthings/oauth/token`,
      clientId: connector.store.oauthClient.id,
      clientSecret: connector.store.oauthClient.secret,
      scope: 'actions',
      redirectUris: ST_REDIRECT_URIS,
      smartThingsClientConfigured: Boolean(connector.store.stClient),
      links: connector.store.grants().map(grant => ({ id: grant.id, createdAt: grant.createdAt, gates: grant.gates, callbacks: Boolean(grant.callback), lastUsedAt: grant.lastUsedAt })),
    });
  });
  app.post('/api/smartthings/setup', sessionOnly, (req, res) => {
    const id = req.body?.stClientId, secret = req.body?.stClientSecret;
    if (typeof id !== 'string' || typeof secret !== 'string' || !/^[A-Za-z0-9._-]{8,200}$/.test(id) || secret.length < 8 || secret.length > 500) {
      res.status(400).json({ error: 'Expected { stClientId, stClientSecret } from the SmartThings Developer Center.' }); return;
    }
    connector.store.setStClient(id, secret);
    res.json({ ok: true });
  });
  app.post('/api/smartthings/link-code', sessionOnly, (req, res) => { res.json(connector.mintLinkCode(req.body?.gates === true)); });
  app.post('/api/smartthings/links/:id/revoke', sessionOnly, (req, res) => {
    if (!connector.store.remove(String(req.params.id ?? ''))) { res.status(404).json({ error: 'No such SmartThings link.' }); return; }
    res.json({ ok: true });
  });
  return connector;
}
