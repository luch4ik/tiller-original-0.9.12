import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Home activity watcher — tails the relay-tuya-bridge event ring into the SSE
 * hub. The bridge fuses two sources (partsbox LAN pushes, demand-driven Tuya
 * cloud logs); this side only mirrors: poll while a client recently asked,
 * persist a small ring so restarts keep the cursor, broadcast batches as
 * `tiller/home/events` (the tiller/ prefix bypasses thread filtering in both
 * clients). With context sync consent, passive polling also mirrors the
 * existing LAN feed without waking the bridge's demand-driven cloud poller.
 */

export type HomeEvent = {
  id: number;
  ts: number;
  deviceId: string;
  name: string;
  code: string;
  value: unknown;
  kind: 'report' | 'command';
  physical: boolean | null;
  /** 'cloud' | 'lan' | 'tv' — kept open for future virtual devices. */
  source: string;
  key: string;
};

const STATE_DIR = process.env.TILLER_STATE_DIR ?? '.';
const RING_FILE = path.join(STATE_DIR, 'home-events.json');
const RING_CAP = 500;
const POLL_MS = 20_000;
const LIVE_POLL_MS = 1_000;
const DEMAND_MS = 5 * 60_000;

type Stored = { cursor: number; events: HomeEvent[] };

function readRing(): Stored {
  try {
    const parsed = JSON.parse(readFileSync(RING_FILE, 'utf8')) as Stored;
    if (Array.isArray(parsed?.events) && typeof parsed?.cursor === 'number') {
      return { cursor: parsed.cursor, events: parsed.events.slice(-RING_CAP) };
    }
  } catch {
    /* first run, or unreadable — start empty */
  }
  return { cursor: 0, events: [] };
}

export function startHomeWatcher(opts: {
  tuyaUrl: string;
  broadcast: (method: string, params: unknown) => void;
  observe?: (events: HomeEvent[]) => void;
  collect?: () => boolean;
}): {
  stop(): void;
  markDemand(): void;
  list(since?: number): { events: HomeEvent[]; cursor: number };
} {
  const stored = readRing();
  let events = stored.events;
  let cursor = stored.cursor;
  let lastDemand = 0;
  let busy = false;
  let lastPoll = 0;
  let lastBridgeDemand = 0;
  let observeFault: string | null = null;

  const persist = (): void => {
    try {
      mkdirSync(STATE_DIR, { recursive: true });
      const tmp = `${RING_FILE}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify({ cursor, events })}\n`, { mode: 0o600 });
      renameSync(tmp, RING_FILE);
    } catch {
      /* a full disk must not kill event flow */
    }
  };

  // Consent is read on every one-second tick, outside the poll's own try. The
  // context store's status() can write (it prunes), so a full disk made this
  // throw from an un-awaited promise once a second: an unhandled rejection is
  // fatal to the process. An unreadable store now means "don't collect".
  let collectFault: string | null = null;
  const collecting = (): boolean => {
    try {
      const allowed = opts.collect?.() ?? false;
      if (collectFault) { collectFault = null; console.log('[home] context consent readable again'); }
      return allowed;
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      if (message !== collectFault) { collectFault = message; console.error(`[home] context consent unreadable; passive mirroring paused: ${message}`); }
      return false;
    }
  };

  const poll = async (): Promise<void> => {
    const passive=Date.now()-lastDemand>DEMAND_MS;
    if (busy || (passive&&(!collecting() || Date.now()-lastPoll<POLL_MS))) return;
    const demand = !passive && Date.now()-lastBridgeDemand >= 60_000;
    busy = true;
    lastPoll = Date.now();
    try {
      const response = await fetch(`${opts.tuyaUrl}/events?since=${cursor}${demand ? "" : "&passive=1"}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if(!response.ok)throw Error('Home bridge unavailable');
      if (demand) lastBridgeDemand = Date.now();
      const body = (await response.json()) as { events?: HomeEvent[]; cursor?: number };
      const fresh = Array.isArray(body?.events) ? body.events : [];
      // Context storage mirrors the feed, it does not gate it: a failure is one
      // line per state change and never holds back the broadcast or the cursor.
      if (fresh.length) {
        try { opts.observe?.(fresh); if (observeFault) { observeFault = null; console.log('[home] context observation recovered'); } }
        catch (error) { const message = (error as Error)?.message ?? String(error); if (message !== observeFault) { observeFault = message; console.error(`[home] context observation failed; feed continues: ${message}`); } }
      }
      if (typeof body?.cursor === 'number' && body.cursor > cursor) cursor = body.cursor;
      if (fresh.length) {
        // A stamped row returns with a new id but its old key — upsert. The
        // batch itself may carry key duplicates (bridge re-fetch overlap);
        // keep only the newest per key or the phone's keyed list crashes.
        const byKey = new Map(fresh.map((e) => [e.key, e]));
        const deduped = [...byKey.values()];
        const keys = new Set(byKey.keys());
        events = [...events.filter((e) => !keys.has(e.key)), ...deduped].slice(-RING_CAP);
        persist();
        opts.broadcast('tiller/home/events', { events: fresh, cursor });
      }
    } catch {
      /* bridge briefly unreachable — next tick retries */
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => void poll(), LIVE_POLL_MS);

  return {
    stop: () => clearInterval(timer),
    markDemand: () => {
      const idle = Date.now() - lastDemand > DEMAND_MS;
      lastDemand = Date.now();
      if (idle) void poll(); // first look after idle shouldn't wait 20s
    },
    list: (since = 0) => ({
      events: events.filter((e) => e.id > since),
      cursor,
    }),
  };
}
