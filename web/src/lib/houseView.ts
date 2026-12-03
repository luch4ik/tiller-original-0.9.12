/**
 * What a device row shows — the web twin of the native `ui/DeviceFace.kt`. Pure: state words, how
 * loud they are, which control is offered, the room. Rules (docs/ops/DEVICES-API.md, contract v2):
 * render by `kind`; gang names from `gangs`; actuators only when `controllable`; a row that is not
 * live shows why and when it was last seen, never its last value as current; an offline house never
 * reads as a dark one.
 */
import type { TuyaDevice } from './client';

export type HouseLan = {
  state: string;
  reason?: string | null;
  reasonText?: string | null;
  rekeyNeeded?: boolean;
  lastOkAt?: number | null;
  checkedAt?: number | null;
};

export type Reach = 'live' | 'stale' | 'offline' | 'unknown';
export type Tone = 'lit' | 'quiet' | 'ghost';
export type Gang = { code: string; label: string; on: boolean };
export type Control =
  | { type: 'switch'; code: string; on: boolean }
  | { type: 'gangs'; gangs: Gang[] }
  | { type: 'curtain'; actions: string[] }
  | { type: 'scene' }
  | { type: 'none' };

export type Face = {
  id: string;
  name: string;
  room: string;
  reach: Reach;
  state: string;
  tone: Tone;
  control: Control;
  lit: boolean;
  was: string | null;
  insight: string | null;
};

export type HouseContext = { stale: boolean; lan: HouseLan | null; busy: boolean; now: number };

export function isPowerSwitchCode(code: string): boolean {
  return code === 'switch' || code === 'switch_led' || /^switch_\d+$/.test(code);
}

export function isWifiCurtain(device: TuyaDevice): boolean {
  return device.category === 'clkg' || typeof device.status?.control === 'string';
}

export function isScene(device: TuyaDevice): boolean {
  return device.category === 'wxkg' || device.name.toLowerCase().includes('scene');
}

export function isSensor(device: TuyaDevice): boolean {
  const cat = device.category;
  if (cat === 'mcs' || cat === 'pir') return true;
  const name = device.name.toLowerCase();
  return name.includes('sensor') || name.includes('motion') || name.includes('door');
}

function isSwitchKind(device: TuyaDevice): boolean {
  const cat = device.category;
  if (cat === 'kg' || cat === 'tdq') return true;
  return Object.entries(device.status ?? {}).some(([code, value]) => isPowerSwitchCode(code) && typeof value === 'boolean');
}

function looksDualGang(device: TuyaDevice): boolean {
  const name = device.name.toLowerCase();
  return name.includes('&') || name.includes('outside') || name.includes('main light') ||
    (name.includes('curtain') && !isWifiCurtain(device));
}

/** v1: boolean power-switch codes from status; error stubs still get the house gangs. */
export function switchCodes(device: TuyaDevice): string[] {
  const fromStatus = Object.entries(device.status ?? {})
    .filter(([code, value]) => isPowerSwitchCode(code) && typeof value === 'boolean')
    .map(([code]) => code)
    .sort();
  if (fromStatus.length) return fromStatus;
  if (isScene(device) || isSensor(device) || isWifiCurtain(device) || !isSwitchKind(device)) return [];
  return looksDualGang(device) ? ['switch_1', 'switch_2'] : ['switch_1'];
}

/** v1 gang words, guessed from the name (v2 sends `gangs`). */
export function switchLabel(device: TuyaDevice, code: string): string {
  const name = device.name.toLowerCase();
  if (name.includes('bathroom') && name.includes('laundry')) return code === 'switch_1' ? 'laundry' : 'bath';
  if (name.includes('outside')) return code === 'switch_1' ? '1' : '2';
  if (name.includes('main light')) return code === 'switch_1' ? 'kitchen' : 'living';
  return code.replace(/^switch_/, '');
}

function sensorWords(device: TuyaDevice, status: Record<string, unknown>): string {
  const bits: string[] = [];
  if (typeof status.doorcontact_state === 'boolean') bits.push(status.doorcontact_state ? 'open' : 'closed');
  if (status.pir === true || status.pir === 'pir') bits.push('motion');
  else if (status.pir === false || status.pir === 'none') bits.push('still');
  if (typeof status.battery_percentage === 'number') bits.push(`battery ${Math.round(status.battery_percentage)}%`);
  if (status.temper_alarm === true) bits.push('tamper');
  return bits.join(' · ') || (device.kind === 'motion_sensor' ? 'motion sensor' : 'sensor');
}

function curtainWords(device: TuyaDevice): string {
  const status = device.status ?? {};
  const bits: string[] = [];
  const percent = typeof status.percent_state === 'number' ? status.percent_state : typeof status.percent_control === 'number' ? status.percent_control : null;
  if (percent !== null) bits.push(`${percent}% open`);
  if (status.control === 'open') bits.push('opening');
  else if (status.control === 'close') bits.push('closing');
  else if (status.control === 'stop') bits.push('stopped');
  // The Kitchen curtain is a relay pair on a motor (switch_1 closes, switch_2 opens).
  if (!bits.length && device.kind === 'curtain') {
    if (status.switch_2 === true) bits.push('opening');
    else if (status.switch_1 === true) bits.push('closing');
    else if (status.switch_1 === false || status.switch_2 === false) bits.push('stopped');
  }
  return bits.join(' · ') || 'curtain';
}

export function reasonWords(reason: string | null | undefined, availability: string | null | undefined): string {
  switch (reason) {
    case 'key_rejected': return 'needs re-key';
    case 'hub_unreachable': return 'hub unreachable';
    case 'gateway_unreachable': return 'gateway not answering';
    case 'device_offline': return 'not answering';
    case 'not_found': return 'not on the home network';
    case 'feed_down': return 'sensor feed down';
    case 'config_missing': return 'not set up yet';
    case 'no_lan_route': return 'no local control';
    case 'stale': return 'not reported lately';
    case 'busy': return 'busy · another app holds it';
    default: return availability === 'unknown' ? 'state unknown' : 'offline';
  }
}

/** Reasons a house-level banner already says, so rows need not repeat them (contract rule 5). */
export function houseCovers(reason: string | null | undefined, lan: HouseLan | null): boolean {
  if (!lan) return false;
  return (lan.rekeyNeeded === true && reason === 'key_rejected') ||
    (lan.state === 'down' && ['hub_unreachable', 'gateway_unreachable', 'key_rejected'].includes(reason ?? ''));
}

export function agoWords(at: number | null | undefined, now: number): string | null {
  if (!at || at <= 0) return null;
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d < 30 ? `${d}d ago` : `${Math.floor(d / 30)}mo ago`;
}

function roomFrom(words: string[], kind: string | undefined): string {
  const has = (...keys: string[]) => keys.some((key) => words.some((word) => word.includes(key)));
  if (kind === 'curtain') return has('kitchen', 'living') ? 'kitchen & living' : 'curtains';
  if (has('kitchen', 'living', 'lounge', 'salon', 'main light')) return 'kitchen & living';
  if (has('bed')) return 'bedroom';
  if (has('bath', 'laundry', 'shower', 'toilet')) return 'bathroom & laundry';
  if (has('outside', 'outdoor', 'parking', 'garden', 'yard', 'porch', 'balcony', 'garage')) return 'outside';
  if (has('curtain', 'blind', 'shutter')) return 'curtains';
  return 'other';
}

/** IR remotes have their own section; the hub speaks through the house banner. */
export function listsAsDevice(device: TuyaDevice): boolean {
  return device.kind !== 'ir_remote' && device.kind !== 'gateway';
}

function insightOf(device: TuyaDevice): string | null {
  return [
    (device.timeCount ?? 0) >= 2 ? 'often around now' : null,
    device.usageCount ? `${device.usageCount} starts this week` : null,
    (device.activeSeconds ?? 0) >= 3600 ? `${Math.floor(device.activeSeconds! / 3600)}h active` : null,
  ].filter(Boolean).join(' · ') || null;
}

function faceV2(device: TuyaDevice, ctx: HouseContext): Face {
  const kind = device.kind;
  const status = device.status ?? {};
  const gangs = (device.gangs?.length ? device.gangs : (device.controls ?? []).filter((c) => c.type === 'bool').map((c) => ({ code: c.code, name: c.label ?? c.code })));
  const room = kind === 'door_sensor' || kind === 'motion_sensor' ? 'sensors'
    : kind === 'scene_button' ? 'scenes'
      : kind === 'gateway' ? 'hub'
        : roomFrom([device.name.toLowerCase(), ...gangs.map((g) => g.name.toLowerCase())], kind);
  const base = { id: device.id, name: device.name, room, insight: insightOf(device) };
  if (!device.online) {
    const reach: Reach = device.availability === 'offline' ? 'offline' : 'unknown';
    const seen = agoWords(device.lastKnown?.at ?? device.lastSeenAt, ctx.now);
    const covered = houseCovers(device.reason, ctx.lan);
    const state = covered && seen ? `last seen ${seen}`
      : covered ? reasonWords(device.reason, device.availability)
        : (device.reasonText ?? reasonWords(device.reason, device.availability)) + (seen ? ` · last seen ${seen}` : '');
    let was: string | null = null;
    const last = device.lastKnown?.status;
    if (last && kind === 'switch' && gangs.length) {
      const on = gangs.filter((g) => last[g.code] === true);
      was = !on.length ? 'was off' : gangs.length === 1 ? 'was on' : `was on: ${on.map((g) => g.name).join(', ')}`;
    } else if (last && (kind === 'door_sensor' || kind === 'motion_sensor')) {
      was = `was ${sensorWords(device, last)}`;
    }
    return { ...base, reach, state, tone: 'ghost', control: { type: 'none' }, lit: false, was };
  }
  const reach: Reach = ctx.stale || device.stale ? 'stale' : 'live';
  const lastKnown = reach === 'stale' ? ' · last known' : '';
  const canAct = device.controllable !== false;
  if (kind === 'door_sensor' || kind === 'motion_sensor') {
    return { ...base, reach, state: sensorWords(device, status) + lastKnown, tone: 'quiet', control: { type: 'none' }, lit: false, was: null };
  }
  if (kind === 'curtain') {
    const control = (device.controls ?? []).find((c) => c.code === 'control' && c.type === 'enum');
    const actions = control?.values?.filter((v) => ['open', 'stop', 'close'].includes(v)) ?? [];
    return {
      ...base, reach, state: ctx.busy ? 'sending…' : curtainWords(device) + lastKnown, tone: 'quiet',
      control: canAct && control ? { type: 'curtain', actions: actions.length ? actions : ['open', 'stop', 'close'] } : { type: 'none' },
      lit: false, was: null,
    };
  }
  if (kind === 'switch') {
    const faces = gangs.map((g) => ({ code: g.code, label: g.name, on: status[g.code] === true }));
    const on = faces.filter((g) => g.on);
    const control: Control = !canAct || !faces.length ? { type: 'none' }
      : faces.length === 1 ? { type: 'switch', code: faces[0].code, on: faces[0].on }
        : { type: 'gangs', gangs: faces };
    const state = ctx.busy ? (faces.length === 1 ? (faces[0].on ? 'turning on…' : 'turning off…') : 'switching…')
      : !faces.length ? (device.power ?? 'no reading')
        : !on.length ? `off${lastKnown}`
          : on.length === faces.length ? `${faces.length === 1 ? 'on' : 'all on'}${lastKnown}`
            : `${on.map((g) => g.label).join(', ')} on${lastKnown}`;
    return { ...base, reach, state, tone: on.length ? 'lit' : 'quiet', control, lit: on.length > 0, was: null };
  }
  if (kind === 'scene_button') return { ...base, reach, state: 'scene', tone: 'quiet', control: { type: 'none' }, lit: false, was: null };
  return { ...base, reach, state: device.reasonText ?? device.power ?? 'no reading', tone: 'ghost', control: { type: 'none' }, lit: false, was: null };
}

export function deviceFace(device: TuyaDevice, ctx: HouseContext): Face {
  if (device.kind) return faceV2(device, ctx);
  const status = device.status ?? {};
  const base = { id: device.id, name: device.name, insight: insightOf(device) };
  const codes = switchCodes(device);
  const words = [device.name.toLowerCase(), ...codes.map((c) => switchLabel(device, c).toLowerCase())];
  const room = isSensor(device) ? 'sensors' : isScene(device) ? 'scenes' : roomFrom(words, undefined);
  if (!device.online) return { ...base, room, reach: 'offline', state: 'offline', tone: 'ghost', control: { type: 'none' }, lit: false, was: null };
  const reach: Reach = ctx.stale ? 'stale' : 'live';
  const lastKnown = reach === 'stale' ? ' · last known' : '';
  if (isSensor(device)) return { ...base, room, reach, state: sensorWords(device, status), tone: 'quiet', control: { type: 'none' }, lit: false, was: null };
  if (isWifiCurtain(device)) {
    return { ...base, room, reach, state: ctx.busy ? 'sending…' : curtainWords(device) + lastKnown, tone: 'quiet', control: { type: 'curtain', actions: ['open', 'stop', 'close'] }, lit: false, was: null };
  }
  if (isScene(device)) return { ...base, room, reach, state: ctx.busy ? 'running…' : 'scene', tone: 'quiet', control: { type: 'scene' }, lit: false, was: null };
  if (!codes.length) {
    return { ...base, room, reach, state: typeof status.error === 'string' ? 'no reading' : device.power ?? 'no remote state', tone: 'ghost', control: { type: 'none' }, lit: false, was: null };
  }
  const gangs = codes.map((code) => ({ code, label: switchLabel(device, code), on: status[code] === true }));
  const on = gangs.filter((g) => g.on);
  if (gangs.length === 1) {
    const state = ctx.busy ? (gangs[0].on ? 'turning on…' : 'turning off…') : `${gangs[0].on ? 'on' : 'off'}${lastKnown}`;
    return { ...base, room, reach, state, tone: gangs[0].on ? 'lit' : 'quiet', control: { type: 'switch', code: gangs[0].code, on: gangs[0].on }, lit: gangs[0].on, was: null };
  }
  const state = ctx.busy ? 'switching…' : !on.length ? `off${lastKnown}` : on.length === gangs.length ? `all on${lastKnown}` : `${on.map((g) => g.label).join(', ')} on${lastKnown}`;
  return { ...base, room, reach, state, tone: on.length ? 'lit' : 'quiet', control: { type: 'gangs', gangs }, lit: on.length > 0, was: null };
}

/** Rooms in the order their first device appears; devices keep the helm's order. */
export function roomGroups(faces: Face[]): { room: string; faces: Face[] }[] {
  const rooms = new Map<string, Face[]>();
  for (const face of faces) {
    const list = rooms.get(face.room);
    if (list) list.push(face); else rooms.set(face.room, [face]);
  }
  return [...rooms].map(([room, members]) => ({ room, faces: members }));
}

export function houseSummary(faces: Face[]): { devices: number; reachable: number; on: number; unreachable: boolean } {
  const reachable = faces.filter((f) => f.reach === 'live' || f.reach === 'stale').length;
  return { devices: faces.length, reachable, on: faces.filter((f) => f.lit).length, unreachable: faces.length > 0 && reachable === 0 };
}
