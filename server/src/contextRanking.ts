/** Deterministic rankings from observed use; never infer a device action. */
export const CONTEXT_ZONE = process.env.TILLER_CONTEXT_TIMEZONE || 'Asia/Jerusalem';
const powerCode = (code: string) => /^(switch|switch_led|switch_\d+|power|control)$/.test(code);
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
const epoch = (value: unknown) => { const n = num(value); return n < 1e12 ? n * 1000 : n; };
const hour = (ts: number) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: CONTEXT_ZONE, hour: 'numeric', hourCycle: 'h23' }).format(ts));
const nearHour = (a: number, b: number) => Math.min(Math.abs(a - b), 24 - Math.abs(a - b)) <= 1;
type Device = { id: string; name: string; online: boolean; power?: string; status?: Record<string, unknown> };
type Stats = { perSwitch?: { deviceId: string; code: string; turnOns?: number; onSeconds?: number }[] };
type Event = { deviceId: string; code: string; ts: number; value: unknown; key?: string };

export function rankDevices<T extends Device>(devices: T[], stats: Stats = {}, events: Event[] = [], now = Date.now()) {
  const currentHour = hour(now);
  const unique = new Map(events.map(e => [e.key || JSON.stringify([e.deviceId, e.code, e.ts, e.value]), e]));
  return devices.map(device => {
    const rows = (Array.isArray(stats.perSwitch) ? stats.perSwitch : []).filter(s => s.deviceId === device.id && powerCode(s.code));
    const usageCount = rows.reduce((sum, s) => sum + num(s.turnOns), 0);
    const activeSeconds = rows.reduce((sum, s) => sum + num(s.onSeconds), 0);
    const history = [...unique.values()].filter(e => e.deviceId === device.id && powerCode(e.code) &&
      epoch(e.ts) <= now && epoch(e.ts) >= now - 7 * 86400000 &&
      [true, 'true', 1, '1', 'on', 'open', 'close'].includes(e.value as string));
    const timeCount = history.filter(e => nearHour(hour(epoch(e.ts)), currentHour)).length;
    const active = device.online && (device.power === 'on' || Object.entries(device.status ?? {}).some(([code, value]) =>
      code !== 'control' && powerCode(code) && [true, 'on'].includes(value as string)) ||
      device.status?.pir === true || device.status?.pir === 'pir' || device.status?.doorcontact_state === true);
    const relevance = timeCount * 4 + Math.log2(1 + usageCount) * 2 + Math.log2(1 + activeSeconds / 3600);
    const contextReason = !device.online ? 'Offline' : active ? 'Active now' : timeCount >= 2 ? 'Used around this time' : usageCount > 0 ? 'Used this week' : null;
    return { ...device, active, usageCount, activeSeconds, timeCount, relevance, contextReason };
  }).sort((a, b) => Number(b.online) - Number(a.online) || Number(b.active) - Number(a.active) ||
    b.relevance - a.relevance || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function rankSuggestions(threads: { id?: string; preview?: string; name?: string; createdAt?: number; updatedAt?: number }[], now = Date.now()) {
  const seenIds = new Set<string>();
  const groups = new Map<string, { text: string; count: number; lastAt: number; timeCount: number }>();
  for (const thread of threads) {
    if (thread.id && seenIds.has(thread.id)) continue;
    if (thread.id) seenIds.add(thread.id);
    const raw = String(thread.preview || thread.name || '').trim();
    if (raw.length < 8) continue;
    // Diagnostic canaries recur frequently but are not useful user starters.
    if (/^(reply|respond|return|output|say)\s+(with\s+)?(exactly|only|the single word|a single word)\b/i.test(raw) ||
        /\b(smoke[- ]?test|canary|health[- ]?check)\b/i.test(raw)) continue;
    // A preview can be an unnamed thread's id or the assistant's greeting
    // (Hermes previews its first reply) — neither is a prompt to offer again.
    if (/^[\w-]*\d[\w-]*$/.test(raw) && /[-_]/.test(raw) ||
        /\b(how|what) (can|may) i (help|assist|do for) you\b|en qu[eé] (te|le) puedo ayudar|чем (я )?могу (вам |тебе )?помочь/i.test(raw)) continue;
    const text = raw.replace(/\s+/g, ' ').slice(0, 120);
    const norm = text.toLocaleLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').slice(0, 100);
    if (norm.length < 6) continue;
    const at = epoch(thread.createdAt || thread.updatedAt);
    if (at > now) continue;
    const group = groups.get(norm) ?? { text, count: 0, lastAt: 0, timeCount: 0 };
    group.count++;
    group.lastAt = Math.max(group.lastAt, at);
    if (at > now - 30 * 86400000 && nearHour(hour(at), hour(now))) group.timeCount++;
    groups.set(norm, group);
  }
  return [...groups.values()].map(s => ({ ...s,
    score: Math.log2(1 + s.count) * 2 + s.timeCount * 2 + Math.max(0, 1 - (now - s.lastAt) / (30 * 86400000)) * 3,
    reason: s.timeCount >= 2 ? 'Around this time' : s.count > 1 ? 'Often used' : 'Recent conversation',
  })).sort((a, b) => b.score - a.score || a.text.localeCompare(b.text)).slice(0, 8)
    .map(({ text, count, reason }) => ({ text, count, reason }));
}

/** A missing analytics service must not prevent controlling devices. */
export function contextTelemetry(base: string) {
  let cache: { stats: Stats; events: Event[] } = { stats: {}, events: [] };
  let expires = 0;
  let pending: Promise<typeof cache> | null = null;
  return async () => {
    if (Date.now() < expires) return cache;
    if (pending) return pending;
    pending = (async () => {
      const get = async (path: string) => {
        const response = await fetch(base + path, { signal: AbortSignal.timeout(3000) });
        if (!response.ok) throw new Error('Telemetry unavailable');
        return response.json();
      };
      const [stats, history] = await Promise.allSettled([get('/stats?days=7'), get('/history?hours=168&limit=5000')]);
      cache = {
        stats: stats.status === 'fulfilled' ? stats.value : {},
        events: history.status === 'fulfilled' && Array.isArray(history.value?.events) ? history.value.events : [],
      };
      expires = Date.now() + 60000;
      return cache;
    })().finally(() => { pending = null; });
    return pending;
  };
}
