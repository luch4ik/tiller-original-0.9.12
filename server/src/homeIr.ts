import { Router } from 'express';

export type IrCommand = { device_id: string; key: string; request_id: string };
export type IrRemote = { id: string; name: string; kind: 'audio' | 'tv' | 'ac'; available: boolean; keys: string[]; reason: string | null; control?: 'climate' };
const keyPattern = /^[A-Za-z0-9_+\-]{1,40}$/;

export function validIrCommand(value: unknown): value is IrCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return Object.keys(body).length === 3 &&
    typeof body.device_id === 'string' && /^[a-z0-9]{20,25}$/.test(body.device_id) &&
    typeof body.key === 'string' && keyPattern.test(body.key) &&
    typeof body.request_id === 'string' && /^[A-Za-z0-9\-]{16,80}$/.test(body.request_id);
}

export function irSnapshot(value: unknown, now = Date.now()): { remotes: IrRemote[]; observedAt: number; physicalVerified: false } {
  if (!value || typeof value !== 'object') throw new Error('Invalid IR inventory');
  const body = value as Record<string, unknown>;
  if (!Array.isArray(body.remotes) || body.remotes.length > 32 || typeof body.observedAt !== 'number' ||
      !Number.isFinite(body.observedAt) || body.observedAt <= 0 || body.observedAt > now + 60_000 || now - body.observedAt > 120_000) {
    throw new Error('Current IR capabilities are unavailable');
  }
  const ids = new Set<string>();
  const remotes = body.remotes.map((remote: unknown): IrRemote => {
    if (!remote || typeof remote !== 'object') throw new Error('Invalid IR remote');
    const row = remote as Record<string, unknown>;
    if (typeof row.id !== 'string' || !/^[a-z0-9]{20,25}$/.test(row.id) || ids.has(row.id) ||
        typeof row.name !== 'string' || !['audio', 'tv', 'ac'].includes(String(row.kind)) ||
        !Array.isArray(row.keys) || row.keys.length > 256 || row.keys.some(key => typeof key !== 'string' || !keyPattern.test(key))) {
      throw new Error('Invalid IR capabilities');
    }
    ids.add(row.id);
    return { id: row.id, name: row.name.slice(0, 100), kind: row.kind as IrRemote['kind'],
      available: row.available === true && row.keys.length > 0, keys: [...new Set(row.keys)] as string[],
      reason: typeof row.reason === 'string' ? row.reason.slice(0, 200) : null,
      ...(row.control === 'climate' ? { control: 'climate' as const } : {}) };
  });
  return { remotes, observedAt: body.observedAt, physicalVerified: false };
}

class IrFailure extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function homeIrRouter(bridgeUrl: string, fetcher: typeof fetch = fetch): Router {
  const router = Router();
  const requests = new Map<string, { at: number; fingerprint: string; result: Promise<unknown> }>();
  const busy = new Set<string>();
  const unavailable = 'IR bridge unavailable. Configure the local blaster and its helper.';
  router.get('/', async (_req, res) => {
    if (!bridgeUrl) { res.status(503).json({ error: unavailable }); return; }
    try {
      const upstream = await fetcher(`${bridgeUrl.replace(/\/$/, '')}/ir`, { redirect: 'error', signal: AbortSignal.timeout(18_000) });
      if (!upstream.ok) throw new Error(unavailable);
      res.setHeader('cache-control', 'no-store');
      res.json(irSnapshot(await upstream.json()));
    } catch { res.status(502).json({ error: unavailable }); }
  });
  router.post('/', async (req, res) => {
    if (!bridgeUrl) { res.status(503).json({ error: unavailable }); return; }
    if (!validIrCommand(req.body)) { res.status(400).json({ error: 'Expected one learned IR key and a unique request_id' }); return; }
    const command = req.body;
    const fingerprint = JSON.stringify([command.device_id, command.key]);
    for (const [identifier, request] of requests) if (Date.now() - request.at > 300_000) requests.delete(identifier);
    let entry = requests.get(command.request_id);
    if (entry && entry.fingerprint !== fingerprint) { res.status(409).json({ error: 'request_id already belongs to another IR command' }); return; }
    if (!entry) {
      if (busy.has(command.device_id)) { res.status(409).json({ error: 'An IR command is already in progress; no command was queued' }); return; }
      if (requests.size >= 256) { res.status(429).json({ error: 'Too many IR commands; wait before sending another' }); return; }
      busy.add(command.device_id);
      const result = (async () => {
        const upstream = await fetcher(`${bridgeUrl.replace(/\/$/, '')}/ir`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
        });
        if (!upstream.ok) throw new IrFailure([400, 409, 429, 503].includes(upstream.status) ? upstream.status : 502,
          'IR command not confirmed. Check the blaster and learned key; physical state is unknown. No automatic retry.');
        const body = await upstream.json() as Record<string, unknown>;
        if (body.ok !== true || body.device_id !== command.device_id || body.key !== command.key || body.status !== 'command-accepted') {
          throw new Error('Unconfirmed IR command');
        }
        return { ok: true, device_id: command.device_id, key: command.key, status: 'command-accepted', physicalVerified: false };
      })().finally(() => { busy.delete(command.device_id); });
      entry = { at: Date.now(), fingerprint, result };
      requests.set(command.request_id, entry);
    }
    try { res.json(await entry.result); }
    catch (error) {
      res.status(error instanceof IrFailure ? error.status : 502).json({
        error: error instanceof IrFailure ? error.message : 'IR command not confirmed; physical state is unknown. No automatic retry.',
      });
    }
  });
  return router;
}
