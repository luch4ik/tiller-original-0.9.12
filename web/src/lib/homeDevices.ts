import type { TuyaDevice } from './client';

export type HomeSnapshot = { devices: TuyaDevice[]; observedAt: number; stale?: boolean; lan?: import('./houseView').HouseLan | null };
export type HomeReport = { deviceId: string; code: string; value: unknown; ts: number; id: number; kind: string };
export type HomeFeed = { events: HomeReport[]; cursor: number };
const listeners = new Set<(feed: HomeFeed) => void>();
export function publishHomeReports(feed: HomeFeed): void { for (const listener of listeners) listener(feed); }
export function subscribeHomeReports(listener: (feed: HomeFeed) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function withStatus(device: TuyaDevice, status: Record<string, unknown>): TuyaDevice {
  const switches = Object.entries(status).filter(([code, value]) => /^(switch(_\d+|_led)?)$/.test(code) && typeof value === 'boolean');
  return { ...device, status, ...(switches.length ? {
    power: switches.some(([, value]) => value) ? 'on' : 'off',
    active: device.online && switches.some(([, value]) => value),
  } : {}) };
}

export class HomeDeviceState {
  readonly pending = new Map<string, { code: string; previous: unknown; optimistic: boolean }>();
  private readonly readings = new Map<string, { at: number; value: unknown }>();
  cursor = 0;
  constructor(public devices: TuyaDevice[] | null = null) {}

  private patch(deviceId: string, code: string, value: unknown): void {
    this.devices = this.devices?.map(device => device.id === deviceId ? withStatus(device, { ...device.status, [code]: value }) : device) ?? null;
  }

  observe(deviceId: string, status: Record<string, unknown>, at = Date.now()): void {
    for (const [code, value] of Object.entries(status)) {
      const key = `${deviceId}:${code}`;
      if (at < (this.readings.get(key)?.at ?? 0)) continue;
      this.readings.set(key, { at, value });
      if (this.pending.get(deviceId)?.code !== code) this.patch(deviceId, code, value);
    }
  }

  snapshot(snapshot: HomeSnapshot): void {
    const previous = new Map(this.devices?.map(device => [device.id, device]));
    const incoming = new Map(snapshot.devices.map(device => [device.id, device]));
    const order = [...previous.keys()].filter(id => incoming.has(id)).concat([...incoming.keys()].filter(id => !previous.has(id)));
    this.devices = order.map(deviceId => {
      const device = incoming.get(deviceId)!;
      const status = { ...device.status };
      for (const [code, value] of Object.entries(status)) {
        const key = `${deviceId}:${code}`;
        if (!snapshot.stale && snapshot.observedAt >= (this.readings.get(key)?.at ?? 0)) this.readings.set(key, { at: snapshot.observedAt, value });
      }
      for (const [key, reading] of this.readings) {
        if (key.startsWith(`${deviceId}:`) && reading.at >= snapshot.observedAt) status[key.slice(deviceId.length + 1)] = reading.value;
      }
      const pending = this.pending.get(deviceId);
      if (pending?.optimistic) status[pending.code] = previous.get(deviceId)?.status?.[pending.code];
      return withStatus(device, status);
    });
  }

  ingest(feed: HomeFeed): void {
    if (!Array.isArray(feed?.events)) return;
    for (const event of [...feed.events].sort((left, right) => left.ts - right.ts || left.id - right.id)) {
      if (event.kind !== 'report' || !Number.isFinite(event.ts) || event.ts <= 0 || event.ts > Date.now() + 60_000) continue;
      this.observe(event.deviceId, { [event.code]: event.value }, event.ts);
    }
    if (Number.isSafeInteger(feed.cursor)) this.cursor = Math.max(this.cursor, feed.cursor);
  }

  begin(deviceId: string, code: string, value: unknown): boolean {
    const device = this.devices?.find(row => row.id === deviceId);
    if (!device?.online || this.pending.has(deviceId)) return false;
    const optimistic = typeof value === 'boolean' && /^(switch(_\d+|_led)?)$/.test(code) && device.category !== 'wxkg';
    this.pending.set(deviceId, { code, previous: device.status?.[code] ?? (device.power === 'on'), optimistic });
    if (optimistic) this.patch(deviceId, code, value);
    return true;
  }

  finish(deviceId: string): void {
    const pending = this.pending.get(deviceId);
    this.pending.delete(deviceId);
    if (pending?.optimistic) this.patch(deviceId, pending.code, this.readings.get(`${deviceId}:${pending.code}`)?.value ?? pending.previous);
  }
}
