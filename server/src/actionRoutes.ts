import type { Express, Request, RequestHandler, Response } from 'express';
import path from 'node:path';
import {
  ActionAudit, ActionError, ActionKeyStore, ActionService, ActionSettingsStore, envHomeLocation, keyPrincipal, parseReportedLocation,
  sessionPrincipal, validRequestId, type ActionExecutors, type Principal, type RunOutcome,
} from './actions.js';
import { distanceMeters } from './automations.js';

/**
 * HTTP surface of actions.ts. Two kinds of caller:
 * - the owner's session (the app, its shortcuts and tiles, the web client): every action, gates included;
 * - an action key (`Authorization: Bearer tak1.…`): only what that key was granted, gates never by default.
 * Key management, the audit trail and settings are session-only, so a leaked key cannot widen itself.
 */
export type ActionRouteOptions = {
  stateDir: string;
  /** TILLER_TOKEN: keys are stored as an HMAC under it, so rotating it revokes every key with every session. */
  signingSecret: string;
  isSession: (req: Request) => boolean;
  bearer: (req: Request) => string | null;
  executors: ActionExecutors;
  now?: () => number;
};

const SOURCE = /^[a-z][a-z0-9-]{0,23}$/;
const RUN_FIELDS = new Set(['requestId', 'confirm', 'location', 'source', 'wait']);
const ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;

function sourceOf(req: Request, fallback: string): string {
  const body = typeof req.body?.source === 'string' ? req.body.source : undefined;
  const value = String(body ?? req.get('x-tiller-source') ?? '').trim().toLowerCase();
  return SOURCE.test(value) ? value : fallback;
}

function fail(res: Response, error: unknown): void {
  if (error instanceof ActionError) { res.status(error.status).json({ error: error.message, code: error.code }); return; }
  console.error(`[action] route failed: ${(error as Error).message}`);
  res.status(500).json({ error: 'The action service failed on the helm.', code: 'internal' });
}

function send(res: Response, outcome: RunOutcome): void {
  if (outcome.retryAfterS) res.setHeader('Retry-After', String(outcome.retryAfterS));
  res.status(outcome.http).json(outcome.ok || outcome.status === 'running' ? outcome : { ...outcome, error: outcome.detail ?? 'Action failed.' });
}

export function registerActionRoutes(app: Express, options: ActionRouteOptions): ActionService {
  const now = options.now ?? Date.now;
  const keys = new ActionKeyStore(path.join(options.stateDir, 'action-keys.json'), options.signingSecret, now);
  const settings = new ActionSettingsStore(path.join(options.stateDir, 'action-settings.json'), envHomeLocation());
  const audit = new ActionAudit(path.join(options.stateDir, 'actions-audit.jsonl'));
  const service = new ActionService(options.executors, keys, settings, audit, now, path.join(options.stateDir, 'actions-known-devices.json'));

  const principalOf = (req: Request): Principal | null => {
    if (options.isSession(req)) return sessionPrincipal(sourceOf(req, 'app'), settings.get());
    const key = keys.verify(options.bearer(req));
    return key ? keyPrincipal(key, sourceOf(req, 'http')) : null;
  };
  const anyCaller: RequestHandler = (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const principal = principalOf(req);
    if (!principal) { res.status(401).json({ error: 'Unauthorized: send the phone session or an action key as a Bearer token.', code: 'unauthorized' }); return; }
    res.locals.principal = principal;
    next();
  };
  const sessionOnly: RequestHandler = (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!options.isSession(req)) { res.status(401).json({ error: 'Unauthorized', code: 'unauthorized' }); return; }
    next();
  };

  app.get('/api/actions', anyCaller, async (_req, res) => {
    try {
      const principal = res.locals.principal as Principal;
      const actions = await service.catalog(principal);
      res.json({ actions, principal: { kind: principal.kind, label: principal.label, gates: principal.gates, nearHome: principal.nearHome }, generatedAt: now() });
    } catch (error) { fail(res, error); }
  });

  app.post('/api/actions/:id/run', anyCaller, async (req, res) => {
    try {
      const id = String(req.params.id ?? '');
      if (!ID.test(id)) { res.status(400).json({ error: 'Invalid action id.', code: 'invalid' }); return; }
      const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
      const unknown = Object.keys(body).filter(key => !RUN_FIELDS.has(key));
      if (unknown.length) { res.status(400).json({ error: `Unknown field(s): ${unknown.join(', ')}. Allowed: ${[...RUN_FIELDS].join(', ')}.`, code: 'invalid' }); return; }
      const requestId = body.requestId ?? req.get('idempotency-key') ?? undefined;
      if (requestId !== undefined && !validRequestId(requestId)) { res.status(400).json({ error: 'requestId must be 8-80 characters of A-Z a-z 0-9 _ -.', code: 'invalid' }); return; }
      // `?confirm=1` is for header-only clients (Tasker's HTTP Request, scripts). A cross-site HTML form
      // can carry the session cookie and a query string, but never an Authorization header or a JSON
      // body, so a caller without the header must say confirm in JSON (as /api/home/gate/open does).
      const confirmQuery = req.get('authorization') ? req.query.confirm : undefined;
      const confirm = body.confirm === true || confirmQuery === 'true' || confirmQuery === '1';
      if (body.confirm !== undefined && typeof body.confirm !== 'boolean') { res.status(400).json({ error: 'confirm must be a boolean.', code: 'invalid' }); return; }
      if (body.wait !== undefined && !(typeof body.wait === 'number' && body.wait >= 0 && body.wait <= 55)) { res.status(400).json({ error: 'wait is seconds, 0-55.', code: 'invalid' }); return; }
      const location = parseReportedLocation(body.location, now());
      const outcome = await service.run(res.locals.principal as Principal, id, {
        requestId: requestId as string | undefined, confirm, location, waitMs: body.wait === undefined ? undefined : (body.wait as number) * 1000,
      });
      send(res, outcome);
    } catch (error) { fail(res, error); }
  });

  /** Poll a run that answered 202; only the principal that started it can see it. */
  app.get('/api/actions/runs/:requestId', anyCaller, (req, res) => {
    const requestId = String(req.params.requestId ?? '');
    if (!validRequestId(requestId)) { res.status(400).json({ error: 'Invalid requestId.', code: 'invalid' }); return; }
    const found = service.lookup(res.locals.principal as Principal, requestId);
    if (!found) { res.status(404).json({ error: 'No run with this requestId (runs are kept 15 minutes).', code: 'not-found' }); return; }
    if (found === 'running') { res.status(202).json({ status: 'running', requestId }); return; }
    send(res, found);
  });

  app.get('/api/actions/audit', sessionOnly, (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 500);
    res.json({ entries: audit.recent(limit) });
  });

  app.get('/api/actions/keys', sessionOnly, (_req, res) => { res.json({ keys: keys.list() }); });
  app.post('/api/actions/keys', sessionOnly, (req, res) => {
    try {
      const minted = keys.mint(req.body ?? {});
      audit.record({ at: now(), requestId: '-', actionId: 'keys.mint', kind: 'admin', principal: 'session', label: 'Owner session', source: sourceOf(req, 'app'),
        outcome: 'ok', http: 201, detail: `minted key ${minted.key.id} “${minted.key.label}” gates=${minted.key.gates.join(',') || 'none'} nearHome=${minted.key.nearHome}`, ms: 0 });
      // The only time the secret leaves the helm.
      res.status(201).json(minted);
    } catch (error) { fail(res, error); }
  });
  app.post('/api/actions/keys/:id', sessionOnly, (req, res) => {
    try {
      const key = keys.update(String(req.params.id ?? ''), req.body ?? {});
      audit.record({ at: now(), requestId: '-', actionId: 'keys.update', kind: 'admin', principal: 'session', label: 'Owner session', source: sourceOf(req, 'app'),
        outcome: 'ok', http: 200, detail: `key ${key.id} gates=${key.gates.join(',') || 'none'} nearHome=${key.nearHome} budget=${key.gateBudgetPerHour}/h`, ms: 0 });
      res.json({ key });
    } catch (error) { fail(res, error); }
  });
  const revoke: RequestHandler = (req, res) => {
    try {
      const key = keys.revoke(String(req.params.id ?? ''));
      audit.record({ at: now(), requestId: '-', actionId: 'keys.revoke', kind: 'admin', principal: 'session', label: 'Owner session', source: sourceOf(req, 'app'),
        outcome: 'ok', http: 200, detail: `revoked key ${key.id} “${key.label}”`, ms: 0 });
      res.json({ key });
    } catch (error) { fail(res, error); }
  };
  app.delete('/api/actions/keys/:id', sessionOnly, revoke);
  // Same, for clients whose HTTP helper only speaks GET and POST (the app's HelmClient).
  app.post('/api/actions/keys/:id/revoke', sessionOnly, revoke);

  const settingsView = () => {
    const current = settings.get();
    const fix = options.executors.trackedLocation?.() ?? null;
    return {
      settings: current,
      tracked: fix ? { at: fix.at, accuracy: fix.accuracy, distanceFromHomeMeters: current.home ? Math.round(distanceMeters(fix.latitude, fix.longitude, current.home.latitude, current.home.longitude)) : null } : null,
    };
  };
  app.get('/api/actions/settings', sessionOnly, (_req, res) => { res.json(settingsView()); });
  app.post('/api/actions/settings', sessionOnly, (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = { ...body };
      // "Use where the phone is now": the freshest fix the phone itself uploaded, never a client claim.
      if (body.homeFromTracked != null) {
        delete patch.homeFromTracked;
        const fix = options.executors.trackedLocation?.() ?? null;
        if (!fix || now() - fix.at > 10 * 60_000 || fix.accuracy > 100) throw new ActionError('No fresh, precise phone location on the helm (needs ≤10 min old, ≤100 m). Open Tiller with Automations › Use location on, then retry.', 409, 'no-location');
        const radius = (body.homeFromTracked as { radiusMeters?: unknown }).radiusMeters ?? 300;
        patch.home = { latitude: fix.latitude, longitude: fix.longitude, radiusMeters: radius };
      }
      settings.update(patch);
      res.json(settingsView());
    } catch (error) { fail(res, error); }
  });

  return service;
}
