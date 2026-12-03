import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * LAN-first home commands — `homectl` on partsbox does verified ~1 s writes
 * over tinytuya with ZERO Tuya cloud quota. Enabled by TILLER_HOMECTL (e.g.
 * "ssh partsbox bin/homectl") — set on the laptop helm, absent on the VPS
 * helm, which reaches the house through the bridge instead. Callers fall back
 * to the bridge when this returns false/null or throws.
 *
 * 2026-11-28: the target map comes from `homectl targets --json` (the partsbox
 * key file written by tuya-rekey), so a re-pair that changes device ids, or a
 * module renamed in Smart Life, needs no helm change. Failures carry homectl's
 * reason (key_rejected, gateway_unreachable, device_offline, hub_unreachable).
 */

const HOMECTL = (process.env.TILLER_HOMECTL ?? '').trim();

/** Fallback (the 2026-11-28 house) for when `homectl targets` cannot be read. */
const STATIC_TARGETS: Record<string, string> = {
  '000000000000000000000f:switch_1': 'kitchen',
  '000000000000000000000f:switch_2': 'livingroom',
  '0000000000000000000019:switch_1': 'bedroom',
  '0000000000000000000011:switch_1': 'abovebed',
  '000000000000000000000c:switch_1': 'laundry',
  '000000000000000000000c:switch_2': 'bathroom',
  '0000000000000000000017:switch_1': 'garden',
  '0000000000000000000013:switch_1': 'outside',
};
const STATIC_KITCHEN_CURTAIN = '0000000000000000000015';
const STATIC_WIFI_CURTAIN = '0000000000000000000010';
const TARGETS_TTL_MS = 10 * 60_000;
const EXIT_REASONS: Record<number, string> = { 3: 'key_rejected', 4: 'gateway_unreachable', 5: 'device_offline', 255: 'hub_unreachable' };
const REASON_TEXT: Record<string, string> = {
  hub_unreachable: "Home hub unreachable — Tiller can't reach the house right now.",
  gateway_unreachable: "The Smart Life gateway isn't answering on the home network.",
  key_rejected: 'Re-pair detected — Tiller needs the new Smart Life keys (re-key).',
  device_offline: "The gateway can't reach this device (power, range or battery).",
  not_found: "This Wi-Fi device isn't on the home network.",
  config_missing: 'Tiller has no local key for this device yet (re-key).',
};

export class LanError extends Error {
  constructor(message: string, readonly reason: string) { super(message); }
}

export type LanTargets = { switches: Record<string, string>; kitchenCurtain: string; wifiCurtain: string };
type LanRead = { devices?: Record<string, { state?: string; status?: Record<string, unknown> }> };
type Row = {
  id: string; status?: Record<string, unknown>; power?: string; online?: boolean; source?: string;
  reason?: string | null; reasonText?: string | null; availability?: string; controllable?: boolean;
  controls?: unknown[]; lastSeenAt?: number | null; lastKnown?: unknown; stale?: boolean;
};

let targetsCache: { at: number; value: LanTargets } | null = null;

function argv(): string[] {
  return HOMECTL.split(/\s+/).filter(Boolean);
}

async function homectl(args: string[], timeout = 12_000): Promise<string> {
  const [bin, ...base] = argv();
  try {
    const { stdout } = await execFileAsync(bin, [...base, ...args], { timeout });
    return stdout;
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string };
    const reason = typeof failure.code === 'number' ? (EXIT_REASONS[failure.code] ?? 'device_offline') : 'hub_unreachable';
    throw Object.assign(new LanError(`homectl ${args[0]}: ${reason}`, reason), { stdout: failure.stdout ?? '' });
  }
}

export function lanAvailable(): boolean {
  return HOMECTL.length > 0;
}

/** The current target map, from the partsbox key file (cached), else the fallback. */
export async function lanTargets(now = Date.now()): Promise<LanTargets> {
  if (targetsCache && now - targetsCache.at < TARGETS_TTL_MS) return targetsCache.value;
  let value: LanTargets = { switches: STATIC_TARGETS, kitchenCurtain: STATIC_KITCHEN_CURTAIN, wifiCurtain: STATIC_WIFI_CURTAIN };
  try {
    const body = JSON.parse(await homectl(['targets', '--json'], 8000)) as {
      targets?: Record<string, { device_id?: string; code?: string }>; kitchen_curtain?: string; curtain2?: string;
    };
    const switches: Record<string, string> = {};
    for (const [target, row] of Object.entries(body.targets ?? {})) {
      if (row?.device_id && row?.code) switches[`${row.device_id}:${row.code}`] = target;
    }
    if (Object.keys(switches).length) {
      value = { switches, kitchenCurtain: body.kitchen_curtain || STATIC_KITCHEN_CURTAIN, wifiCurtain: body.curtain2 || STATIC_WIFI_CURTAIN };
    }
  } catch {
    /* an older partsbox without `targets`, or the hub is down: the fallback map */
  }
  targetsCache = { at: now, value };
  return value;
}

/** Test seam: forget the cached target map. */
export function resetLanTargets(): void {
  targetsCache = null;
}

/**
 * Try the command over LAN. Returns true when handled (homectl verifies its
 * own write), false when this command has no LAN route, throws LanError on a
 * LAN failure (callers fall back to the bridge on both false and throw).
 */
export async function lanCommand(deviceId: string, code: string, value: unknown): Promise<boolean> {
  if (!lanAvailable()) return false;
  const targets = await lanTargets();
  if (deviceId === targets.wifiCurtain) {
    if (code === 'control' && ['open', 'close', 'stop'].includes(String(value))) {
      await homectl(['curtain2', String(value)]);
      return true;
    }
    if (code === 'percent_control' && Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100) {
      await homectl(['curtain2', 'pct', String(value)]);
      return true;
    }
    return false;
  }
  if (deviceId === targets.kitchenCurtain) {
    // A 2-relay motor module: open/close/stop are interlocked in homectl. A v1
    // client toggling a relay gets the matching motor action, never both on.
    let action: string | null = null;
    if (code === 'control' && ['open', 'close', 'stop'].includes(String(value))) action = String(value);
    if ((code === 'switch_1' || code === 'switch_2') && typeof value === 'boolean') action = value ? (code === 'switch_1' ? 'close' : 'open') : 'stop';
    if (!action) return false;
    await homectl(['curtain', action]);
    return true;
  }
  const target = targets.switches[`${deviceId}:${code}`];
  if (!target || typeof value !== 'boolean') return false;
  await homectl([value ? 'on' : 'off', target]);
  return true;
}

/** One fresh read of every LAN device (no sleepy sensors). Throws LanError. */
export async function lanStatus(): Promise<LanRead> {
  let stdout: string;
  try {
    stdout = await homectl(['status', '--json', '--no-sensors'], 25_000);
  } catch (error) {
    // homectl exits non-zero when a device is dark, and still prints its JSON.
    stdout = (error as { stdout?: string }).stdout ?? '';
    if (!stdout.trim()) throw error;
  }
  try {
    const body = JSON.parse(stdout) as LanRead;
    if (body && typeof body.devices === 'object') return body;
  } catch { /* fall through */ }
  throw new LanError('homectl status: no JSON (an older partsbox?)', 'hub_unreachable');
}

function lanKnows(targets: LanTargets, deviceId: string): boolean {
  return deviceId === targets.kitchenCurtain || deviceId === targets.wifiCurtain ||
    Object.keys(targets.switches).some(key => key.startsWith(`${deviceId}:`));
}

function powerOf(status: Record<string, unknown>): string {
  const switches = Object.entries(status).filter(([code, value]) => /^switch(_\d+)?$/.test(code) && typeof value === 'boolean');
  if (!switches.length) return 'unknown';
  return switches.some(([, value]) => value) ? 'on' : 'off';
}

/**
 * When the bridge cannot reach the hub but this helm can (the laptop at home,
 * the VPS tunnel down), patch those rows from one LAN read. A house-level
 * fault the bridge already named (a rejected key, a dark gateway) is the same
 * fault from here, so those rows are left alone.
 */
export async function lanEnrichSnapshot(devices: Row[]): Promise<void> {
  if (!lanAvailable()) return;
  const targets = await lanTargets();
  const isSwitch = (id: string) => Object.keys(targets.switches).some(key => key.startsWith(`${id}:`));
  const hasSwitchCodes = (device: Row) => Object.entries(device.status ?? {})
    .some(([code, value]) => /^switch_\d+$/.test(code) && typeof value === 'boolean');
  const needs = devices.filter(device => lanKnows(targets, device.id) && (
    device.reason === 'hub_unreachable' ||
    // a v1 bridge (no reasons): a dark row, or a switch row that lost its codes
    (device.reason === undefined && (device.online !== true || (isSwitch(device.id) && !hasSwitchCodes(device))))));
  if (!needs.length) return;
  let read: LanRead;
  try { read = await lanStatus(); } catch { return; }
  const now = Date.now();
  for (const device of needs) {
    const row = read.devices?.[device.id];
    if (row?.state === 'ok' && row.status && Object.keys(row.status).length) {
      device.status = { ...row.status };
      device.power = powerOf(device.status);
      device.online = true;
      device.source = 'lan';
      if (device.reason !== undefined) {
        Object.assign(device, { reason: null, reasonText: null, availability: 'online', lastSeenAt: now,
          lastKnown: null, stale: false, controllable: (device.controls?.length ?? 0) > 0 });
      }
    } else if (row?.state && device.reason !== undefined) {
      const reason = row.state === 'error' ? 'device_offline' : row.state;
      Object.assign(device, { reason, reasonText: REASON_TEXT[reason] ?? device.reasonText ?? null,
        availability: reason === 'device_offline' || reason === 'not_found' ? 'offline' : 'unknown' });
    }
  }
}

/**
 * Fresh device status over LAN, the verify read after a command. Null when the
 * LAN has no route for this device (the caller asks the bridge). Throws
 * LanError when the route exists but the device does not answer.
 */
export async function lanShadow(deviceId: string): Promise<Record<string, unknown> | null> {
  if (!lanAvailable()) return null;
  const targets = await lanTargets();
  if (!lanKnows(targets, deviceId)) return null;
  const read = await lanStatus();
  const row = read.devices?.[deviceId];
  if (row?.state === 'ok' && row.status && Object.keys(row.status).length) return row.status;
  const reason = row?.state === 'error' ? 'device_offline' : (row?.state ?? 'device_offline');
  throw new LanError(REASON_TEXT[reason] ?? 'No LAN reading for this device.', reason);
}
