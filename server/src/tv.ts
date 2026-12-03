import { Router } from 'express';

export type TvCommand = { command: string; value?: number | boolean; request_id: string };
const keys = new Set(['power_off', 'power_on', 'up', 'down', 'left', 'right', 'select', 'back', 'home', 'menu', 'source', 'play', 'pause', 'stop']);
const commandPattern = /^[a-z][a-z0-9_]{0,31}$/;

export function validTvCommand(value: unknown): value is TvCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => !['command', 'value', 'request_id'].includes(key)) ||
      typeof body.command !== 'string' || !commandPattern.test(body.command) ||
      typeof body.request_id !== 'string' || !/^[A-Za-z0-9\-]{16,80}$/.test(body.request_id)) return false;
  if (body.command === 'volume') return Number.isInteger(body.value) && Number(body.value) >= 0 && Number(body.value) <= 100;
  if (body.command === 'mute') return typeof body.value === 'boolean';
  return keys.has(body.command) && !('value' in body);
}

export function tvSnapshot(value: unknown, now = Date.now()) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid TV status');
  const body = value as Record<string, unknown>;
  if (body.id !== 'samsung-tv' || body.readback !== true || typeof body.observedAt !== 'number' ||
      !Number.isFinite(body.observedAt) || body.observedAt <= 0 || body.observedAt > now + 60_000 || now - body.observedAt > 120_000 ||
      !Array.isArray(body.commands) || body.commands.length > 32 || !['on', 'off', 'unknown'].includes(String(body.power)) ||
      !(body.volume === null || Number.isInteger(body.volume) && Number(body.volume) >= 0 && Number(body.volume) <= 100) ||
      !(body.muted === null || typeof body.muted === 'boolean')) throw new Error('Current TV status unavailable');
  const seen = new Set<string>();
  const commands = body.commands.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid TV command');
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'string' || !commandPattern.test(item.id) || seen.has(item.id) ||
        typeof item.label !== 'string' || !['volume', 'power', 'navigation', 'playback', 'input'].includes(String(item.group))) throw new Error('Invalid TV command');
    seen.add(item.id);
    let range: { type: 'integer'; min: number; max: number } | { type: 'boolean' } | undefined;
    if (item.id === 'volume' || item.id === 'mute') {
      if (!item.value || typeof item.value !== 'object') throw new Error('Missing TV value range');
      const spec = item.value as Record<string, unknown>;
      if (item.id === 'volume' && spec.type === 'integer' && spec.min === 0 && spec.max === 100) range = { type: 'integer', min: 0, max: 100 };
      else if (item.id === 'mute' && spec.type === 'boolean') range = { type: 'boolean' };
      else throw new Error('Invalid TV value range');
    } else if (!keys.has(item.id) || 'value' in item) throw new Error('Unsupported TV capability');
    return { id: item.id, label: item.label.slice(0, 80), group: item.group as string, ...(range ? { value: range } : {}) };
  });
  const available = body.available === true && commands.length > 0;
  return { id: 'samsung-tv', name: 'TV Samsung', model: typeof body.model === 'string' ? body.model.slice(0, 100) : null,
    available, power: body.power as 'on' | 'off' | 'unknown', volume: body.volume as number | null, muted: body.muted as boolean | null,
    readback: true, observedAt: body.observedAt, backend: body.backend === 'samsung-lan' ? 'samsung-lan' : null,
    commands: available ? commands : [], reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : null };
}

class TvFailure extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function tvRouter(bridgeUrl: string, fetcher: typeof fetch = fetch): Router {
  const router = Router();
  const requests = new Map<string, { at: number; fingerprint: string; result: Promise<unknown> }>();
  let busy = false;
  router.get('/', async (_req, res) => {
    if (!bridgeUrl) { res.status(503).json({ error: 'TV bridge unavailable' }); return; }
    try {
      const upstream = await fetcher(`${bridgeUrl.replace(/\/$/, '')}/tv`, { redirect: 'error', signal: AbortSignal.timeout(22_000) });
      if (!upstream.ok) throw new Error('TV bridge unavailable');
      res.setHeader('cache-control', 'no-store');
      res.json(tvSnapshot(await upstream.json()));
    } catch { res.status(502).json({ error: 'Current TV status unavailable' }); }
  });
  router.post('/', async (req, res) => {
    if (!bridgeUrl) { res.status(503).json({ error: 'TV bridge unavailable' }); return; }
    if (!validTvCommand(req.body)) { res.status(400).json({ error: 'Expected an explicit TV command and unique request_id' }); return; }
    const command = req.body;
    const fingerprint = JSON.stringify([command.command, command.value]);
    for (const [identifier, request] of requests) if (Date.now() - request.at > 300_000) requests.delete(identifier);
    let entry = requests.get(command.request_id);
    if (entry && entry.fingerprint !== fingerprint) { res.status(409).json({ error: 'request_id already belongs to another TV command' }); return; }
    if (!entry) {
      if (busy) { res.status(409).json({ error: 'A TV command is already in progress; no command was queued' }); return; }
      if (requests.size >= 256) { res.status(429).json({ error: 'Too many TV commands' }); return; }
      busy = true;
      const result = (async () => {
        const upstream = await fetcher(`${bridgeUrl.replace(/\/$/, '')}/tv`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(22_000),
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
        });
        if (!upstream.ok) throw new TvFailure([400, 409, 429, 503].includes(upstream.status) ? upstream.status : 502,
          'TV command not confirmed. No automatic retry.');
        const body = await upstream.json() as Record<string, unknown>;
        if (body.ok !== true || body.command !== command.command || body.request_id !== command.request_id || body.status !== 'command-accepted') throw new Error('Unconfirmed TV command');
        return { ok: true, command: command.command, request_id: command.request_id, status: 'command-accepted', physicalVerified: false };
      })().finally(() => { busy = false; });
      entry = { at: Date.now(), fingerprint, result };
      requests.set(command.request_id, entry);
    }
    try { res.json(await entry.result); }
    catch (error) { res.status(error instanceof TvFailure ? error.status : 502).json({ error: 'TV command not confirmed. No automatic retry.' }); }
  });
  return router;
}
