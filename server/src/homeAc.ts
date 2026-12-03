import { Router } from 'express';

/** The living-room AC: KELON IR through the bridge's `/ac` (partsbox `acctl`).
 * Power is a toggle on this unit, so the state below is what acctl last made
 * the AC do, never a reading from it. */
export const AC_MODES = ['cool', 'heat', 'dry', 'fan', 'smart'] as const;
export const AC_FANS = ['auto', 'low', 'med', 'high'] as const;
export type AcState = { power: 'on' | 'off' | 'unknown'; mode: string; temp: number; fan: string; updated: string | null; timers: string[]; readback: false;
  /** v2 (docs/ops/DEVICES-API.md): when the remembered state was set, and whether it is too old to trust. */
  updatedAt?: number | null; ageS?: number | null; stale?: boolean; staleReason?: string | null };
export type AcCommand = {
  action: 'on' | 'off' | 'set' | 'toggle' | 'sync' | 'timer';
  temp?: number; mode?: string; fan?: string; power?: 'on' | 'off'; timer?: 'on' | 'off' | 'cancel'; minutes?: number;
};

const allowedKeys = new Set(['action', 'temp', 'mode', 'fan', 'power', 'timer', 'minutes']);

export function validAcCommand(value: unknown): value is AcCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => !allowedKeys.has(key))) return false;
  if (body.temp !== undefined && !(Number.isInteger(body.temp) && (body.temp as number) >= 16 && (body.temp as number) <= 30)) return false;
  if (body.mode !== undefined && !(AC_MODES as readonly unknown[]).includes(body.mode)) return false;
  if (body.fan !== undefined && !(AC_FANS as readonly unknown[]).includes(body.fan)) return false;
  const state = body.temp !== undefined || body.mode !== undefined || body.fan !== undefined;
  switch (body.action) {
    case 'on': case 'set': return body.power === undefined && body.timer === undefined && body.minutes === undefined;
    case 'off': case 'toggle': return !state && body.power === undefined && body.timer === undefined && body.minutes === undefined;
    case 'sync': return !state && (body.power === 'on' || body.power === 'off') && body.timer === undefined && body.minutes === undefined;
    case 'timer':
      if (body.timer === 'cancel') return !state && body.minutes === undefined;
      return (body.timer === 'on' || (body.timer === 'off' && !state)) &&
        Number.isInteger(body.minutes) && (body.minutes as number) >= 1 && (body.minutes as number) <= 1440;
    default: return false;
  }
}

export function acState(value: unknown, now = Date.now()): AcState {
  if (!value || typeof value !== 'object') throw new Error('Invalid AC state');
  const body = value as Record<string, unknown>;
  const power = body.power === 'on' || body.power === 'off' ? body.power : 'unknown';
  if (typeof body.mode !== 'string' || !(AC_MODES as readonly string[]).includes(body.mode) ||
      typeof body.fan !== 'string' || !(AC_FANS as readonly string[]).includes(body.fan) ||
      !Number.isInteger(body.temp) || (body.temp as number) < 16 || (body.temp as number) > 30) {
    throw new Error('Invalid AC state');
  }
  const timers = Array.isArray(body.timers) ? body.timers.filter((t): t is string => typeof t === 'string').slice(0, 8).map(t => t.slice(0, 200)) : [];
  const state: AcState = { power, mode: body.mode, temp: body.temp as number, fan: body.fan,
    updated: typeof body.updated === 'string' ? body.updated.slice(0, 40) : null, timers, readback: false };
  // Nothing reads the AC back: say how old the remembered state is (the bridge
  // computes it from acctl's local timestamp) instead of presenting it as live.
  if (typeof body.stale === 'boolean') {
    const updatedAt = typeof body.updatedAt === 'number' && Number.isFinite(body.updatedAt) ? body.updatedAt : null;
    state.updatedAt = updatedAt;
    state.ageS = updatedAt === null ? null : Math.max(0, Math.round((now - updatedAt) / 1000));
    state.stale = body.stale;
    state.staleReason = typeof body.staleReason === 'string' ? body.staleReason.slice(0, 200) : null;
  }
  return state;
}

export function homeAcRouter(bridgeUrl: string, fetcher: typeof fetch = fetch): Router {
  const router = Router();
  const base = bridgeUrl.replace(/\/$/, '');
  const unavailable = 'AC control unavailable. Check the home bridge and the partsbox blaster.';
  let busy = false;
  router.get('/', async (_req, res) => {
    if (!bridgeUrl) { res.status(503).json({ error: unavailable }); return; }
    try {
      const upstream = await fetcher(`${base}/ac`, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (!upstream.ok) throw new Error(unavailable);
      res.setHeader('cache-control', 'no-store');
      res.json(acState(await upstream.json()));
    } catch { res.status(502).json({ error: unavailable }); }
  });
  router.post('/', async (req, res) => {
    if (!bridgeUrl) { res.status(503).json({ error: unavailable }); return; }
    if (!validAcCommand(req.body)) { res.status(400).json({ error: 'Invalid AC command' }); return; }
    if (busy) { res.status(409).json({ error: 'An AC command is already in progress; nothing was queued' }); return; }
    busy = true;
    try {
      const upstream = await fetcher(`${base}/ac`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(req.body),
      });
      const body = await upstream.json().catch(() => ({})) as Record<string, unknown>;
      let state: AcState | null = null;
      try { state = acState(body.state); } catch { state = null; }
      if (!upstream.ok || body.ok !== true) {
        res.status(upstream.status === 400 ? 400 : 502).json({
          error: 'AC command not confirmed; the AC may not have changed. No automatic retry.', state });
        return;
      }
      res.json({ ok: true, state, physicalVerified: false });
    } catch {
      res.status(502).json({ error: 'AC command not confirmed; the AC may not have changed. No automatic retry.', state: null });
    } finally { busy = false; }
  });
  return router;
}
