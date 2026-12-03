import { execFile } from 'node:child_process';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { distanceMeters } from './automations.js';
import { GATES, isGateId, resolveGate, type GateId, type GateRequest } from './palgate.js';

/**
 * Automatable home actions: one catalog and one run endpoint that Samsung Modes and Routines (via the
 * app's shortcuts), Tasker/MacroDroid, Quick Settings tiles and the SmartThings connector all share.
 *
 * The catalog is pure data built from the real inventories (bridge snapshot, TV, IR, AC) plus the
 * fixed house table below, which only supplies stable ids and friendly labels: an id that a phone
 * shortcut or a Routine embeds must survive a device going offline, so a known gang missing from the
 * inventory is listed as unavailable rather than dropped.
 *
 * Nothing here can reach a device by itself. Every physical effect goes through an executor injected
 * by index.ts (the same `tuyaCommand`, `openGate`, bridge `/ac` `/tv` `/ir` paths the app uses), so
 * tests drive fakes and this module never imports the PalGate opener.
 */

// ------------------------------------------------------------------ kinds

export type ActionKind = 'gate' | 'light' | 'switch' | 'lights' | 'curtain' | 'curtains' | 'ac' | 'tv' | 'audio' | 'routine';
export const ACTION_KINDS: readonly ActionKind[] = ['gate', 'light', 'switch', 'lights', 'curtain', 'curtains', 'ac', 'tv', 'audio', 'routine'];

const GATE_LABELS: Record<GateRequest, string> = {
  btzet: 'Main gate',
  shlomi: 'Gate B 15 gate',
  trio: 'Gate C gate',
  auto: 'Gate by time of day',
};

/** Friendlier spellings accepted on the run route; the catalog and audit use the canonical id. */
export const ACTION_ALIASES: Record<string, string> = {
  'gate.main': 'gate.btzet',
  'lights.off': 'lights.all.off',
  'goodbye': 'routine.goodbye',
};

// ------------------------------------------------------------------ inventory

/** One row of the helm's device inventory (docs/ops/DEVICES-API.md v2; a v1 bridge sends only the first fields). */
export type DeviceRow = {
  id: string; name?: string; tuyaName?: string; category?: string; kind?: string; online?: boolean; status?: Record<string, unknown>;
  gangs?: { code: string; name: string }[]; controls?: { code: string; type?: string }[];
  controllable?: boolean; availability?: string; reason?: string | null; reasonText?: string | null;
};
export type IrRemoteRow = { id: string; name: string; kind: string; available: boolean; keys: string[] };
export type Inventory = {
  /** `remembered`: the inventory read failed (why); these are the last rows that answered, without live state. */
  devices: { ok: true; rows: DeviceRow[]; remembered?: string } | { ok: false; error: string };
  tv: { ok: true; available: boolean; power: string; commands: string[] } | { ok: false; error: string };
  ir: { ok: true; remotes: IrRemoteRow[] } | { ok: false; error: string };
  ac: { ok: true; power: string; mode: string } | { ok: false; error: string };
};
export type CatalogConfig = { tuya: boolean; bridge: boolean; gates: boolean; goodbye: boolean };

/** What an action does, as data; `ActionService.execute` is the only interpreter. */
export type Plan =
  | { type: 'gate'; gate: GateRequest }
  | { type: 'tuya'; steps: { deviceId: string; code: string; value: boolean | string; label: string }[] }
  | { type: 'ac'; command: { action: 'on' | 'off'; mode?: string } }
  | { type: 'tv'; command: 'power_on' | 'power_off' | 'mute'; value?: boolean }
  | { type: 'ir'; deviceId: string; key: string }
  | { type: 'goodbye'; lightsOnly: boolean };

export type ActionDef = {
  id: string; label: string; kind: ActionKind; group: string; target: string; icon: string;
  needsConfirm: boolean; sensitive: boolean; available: boolean; reason: string | null; plan: Plan;
};
export type CatalogEntry = Omit<ActionDef, 'plan'> & { permitted: boolean; permittedReason: string | null };

const OFFLINE = 'Device offline (the home LAN or bridge cannot reach it)';
const NO_BRIDGE = 'No home bridge configured on this helm';
const GANG_CODE = /^(switch(_\d+)?|switch_led)$/;
/** A switch gang named for an appliance stays out of the lights (and of "all lights off"). */
const APPLIANCE = /\b(boiler|heater|pump|fridge|freezer|socket|plug|outlet|fan|washer|dryer|dishwasher|oven|kettle)\b|דוד|משאבה/i;
/** What "outside lights" means: gangs whose own or device name is outdoor. */
const OUTDOOR = /\b(outside|outdoor|garden|yard|porch|entrance|parking|balcony|patio|terrace)\b|חוץ|גינה|חניה|מרפסת|כניסה/i;

export type Gang = { slug: string; label: string; deviceId: string; code: string; light: boolean; outdoor: boolean; row: DeviceRow };
export type Curtain = { slug: string; label: string; deviceId: string; row: DeviceRow };

/** v2 rows say what they are; a v1 row falls back to the category and name rules both clients used. */
function rowKind(row: DeviceRow): 'switch' | 'curtain' | 'other' {
  if (typeof row.kind === 'string') return row.kind === 'switch' ? 'switch' : row.kind === 'curtain' ? 'curtain' : 'other';
  const name = row.name ?? '';
  const category = row.category ?? '';
  if (category === 'clkg' || typeof row.status?.control === 'string' || /curtain/i.test(name)) return 'curtain';
  if (['mcs', 'pir', 'wxkg', 'wg2'].includes(category) || category.startsWith('infrared') || /sensor|motion|door|scene|gateway/i.test(name)) return 'other';
  if (category === 'kg' || category === 'tdq' || Object.entries(row.status ?? {}).some(([key, value]) => GANG_CODE.test(key) && typeof value === 'boolean')) return 'switch';
  return 'other';
}

/** The v2 `gangs` (labels from the devices lane); a v1 row's gangs come from its controls or live status. */
function gangsOf(row: DeviceRow): { code: string; name: string }[] {
  const listed = Array.isArray(row.gangs) ? row.gangs.filter(gang => gang && typeof gang.code === 'string' && GANG_CODE.test(gang.code)) : [];
  if (listed.length) return listed.map(gang => ({ code: gang.code, name: typeof gang.name === 'string' && gang.name.trim() ? gang.name.trim() : row.name?.trim() || gang.code }));
  const fromControls = (row.controls ?? []).filter(control => typeof control?.code === 'string' && GANG_CODE.test(control.code)).map(control => control.code);
  const fromStatus = Object.entries(row.status ?? {}).filter(([key, value]) => GANG_CODE.test(key) && typeof value === 'boolean').map(([key]) => key);
  const codes = [...new Set(fromControls.length ? fromControls : fromStatus.length ? fromStatus : ['switch_1'])].sort();
  const base = row.name?.trim() || 'Switch';
  return codes.map(code => ({ code, name: codes.length === 1 ? base : `${base} ${code.replace(/^switch_?/, '') || '1'}` }));
}

/**
 * A readable id part from a name ("Living room" → `living-room`, "bedroom light" → `bedroom`,
 * "Curtain 2" → `curtain-2`). Null when no ASCII is left (a Hebrew-only name): the caller then uses
 * the device id. Names survived the 11-28 re-pair while device ids did not, which is why ids follow names.
 */
export function nameSlug(name: string, drop: RegExp = /^$/): string | null {
  const words = name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  const kept = words.filter(word => !drop.test(word));
  const chosen = kept.some(word => /[a-z]/.test(word)) ? kept : words;
  return chosen.join('-').slice(0, 32).replace(/-+$/, '') || null;
}

const capital = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

/**
 * The gangs and curtains of an inventory, each with a unique slug. Slugs are handed out in a stable
 * order (device id, then code) because the helm re-ranks rows by use and an id must not follow that;
 * the result keeps the inventory's order for display.
 */
export function houseParts(rows: DeviceRow[]): { gangs: Gang[]; curtains: Curtain[] } {
  type Entry = { row: DeviceRow; gang?: { code: string; name: string } };
  const entries: Entry[] = [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string') continue;
    const kind = rowKind(row);
    if (kind === 'switch') for (const gang of gangsOf(row)) entries.push({ row, gang });
    else if (kind === 'curtain') entries.push({ row });
  }
  // Gangs (light.* / switch.*) and curtains (curtain.*) are separate id spaces: "Kitchen" may be both.
  const used = { gang: new Set<string>(), curtain: new Set<string>() };
  const slugs = new Map<Entry, string>();
  const order = (entry: Entry) => `${entry.row.id}:${entry.gang?.code ?? ''}`;
  for (const entry of [...entries].sort((a, b) => order(a).localeCompare(order(b)))) {
    const fallback = entry.gang ? `${entry.row.id}-${entry.gang.code.replace(/^switch_?/, '') || '1'}` : entry.row.id;
    const base = (entry.gang ? nameSlug(entry.gang.name, /^lights?$/) : nameSlug(entry.row.name ?? '', /^curtains?$/)) ?? fallback;
    const space = entry.gang ? used.gang : used.curtain;
    let slug = base;
    for (let n = 2; space.has(slug); n++) slug = `${base}-${n}`;
    space.add(slug);
    slugs.set(entry, slug);
  }
  const gangs: Gang[] = [], curtains: Curtain[] = [];
  for (const entry of entries) {
    const slug = slugs.get(entry)!;
    if (entry.gang) {
      const name = entry.gang.name;
      const light = !['cz', 'pc'].includes(entry.row.category ?? '') && !APPLIANCE.test(name) && !APPLIANCE.test(entry.row.name ?? '');
      gangs.push({ slug, deviceId: entry.row.id, code: entry.gang.code, light, row: entry.row,
        label: light && !/\blights?\b/i.test(name) ? `${capital(name)} light` : capital(name),
        outdoor: OUTDOOR.test(name) || OUTDOOR.test(entry.row.name ?? '') });
    } else curtains.push({ slug, deviceId: entry.row.id, row: entry.row, label: capital(entry.row.name?.trim() || 'Curtain') });
  }
  return { gangs, curtains };
}

function rowAvailability(config: CatalogConfig, row: DeviceRow, remembered: string | null): { available: boolean; reason: string | null } {
  if (!config.tuya) return { available: false, reason: NO_BRIDGE };
  if (remembered) return { available: true, reason: `Live status unknown; using the last known device list (${remembered})` };
  if (row.controllable === false || row.online === false) return { available: false, reason: row.reasonText?.slice(0, 160) || OFFLINE };
  return { available: true, reason: null };
}

function groupAvailability(config: CatalogConfig, members: DeviceRow[], remembered: string | null, empty: string): { available: boolean; reason: string | null } {
  if (!config.tuya) return { available: false, reason: NO_BRIDGE };
  const distinct = [...new Map(members.map(row => [row.id, row])).values()];
  if (!distinct.length) return { available: false, reason: empty };
  const states = distinct.map(row => rowAvailability(config, row, remembered));
  const down = states.filter(state => !state.available);
  if (down.length === states.length) return { available: false, reason: down[0].reason };
  if (down.length) return { available: true, reason: `${down.length} of ${states.length} devices unavailable: ${down[0].reason}` };
  return { available: true, reason: states[0].reason };
}

/** `vol+` → `volume-up`, `vol-` → `volume-down`; anything else is slugged. */
export function irKeySlug(key: string): string {
  const lower = key.toLowerCase();
  if (/^vol(ume)?\+$/.test(lower) || /^vol(ume)?_?up$/.test(lower)) return 'volume-up';
  if (/^vol(ume)?-$/.test(lower) || /^vol(ume)?_?down$/.test(lower)) return 'volume-down';
  return nameSlug(lower) ?? 'key';
}
function irKeyLabel(key: string): string {
  const s = irKeySlug(key);
  return s === 'volume-up' ? 'volume up' : s === 'volume-down' ? 'volume down' : s.replace(/-/g, ' ');
}

/**
 * Pure: the full action list for this inventory, in the order a UI should show it. Gangs and
 * curtains come from the live rows (kind, gangs, controllable, reasonText); composites and the
 * gate, AC, TV, IR and goodbye actions keep fixed ids, so a routine that embeds one keeps working
 * whatever the inventory says today.
 */
export function buildCatalog(inventory: Inventory, config: CatalogConfig): ActionDef[] {
  const out: ActionDef[] = [];
  const add = (def: ActionDef) => { if (!out.some(existing => existing.id === def.id)) out.push(def); };

  // Gates: the fixed PalGate table only. Physical actuation always needs an explicit confirm.
  for (const gate of [...Object.keys(GATES), 'auto'] as GateRequest[]) {
    add({ id: `gate.${gate}`, label: GATE_LABELS[gate], kind: 'gate', group: 'Gates', target: gate, icon: 'gate',
      needsConfirm: true, sensitive: true, available: config.gates, reason: config.gates ? null : 'Gates are not available on this helm', plan: { type: 'gate', gate } });
  }

  const rows = inventory.devices.ok ? inventory.devices.rows : [];
  const remembered = inventory.devices.ok ? inventory.devices.remembered ?? null : null;
  const missing = inventory.devices.ok ? null : `Home inventory unavailable (${inventory.devices.error})`;
  const { gangs, curtains } = houseParts(rows);
  const lights = gangs.filter(gang => gang.light);
  const outside = lights.filter(gang => gang.outdoor);
  const steps = (members: Gang[], value: boolean) => members.map(gang => ({ deviceId: gang.deviceId, code: gang.code, value, label: gang.label }));

  // Composites first among the lights: they are what routines want.
  add({ id: 'lights.all.off', label: 'All lights off', kind: 'lights', group: 'Lights', target: 'all', icon: 'lights-off', needsConfirm: false, sensitive: false,
    ...groupAvailability(config, lights.map(gang => gang.row), remembered, missing ?? 'No lights in the home inventory'), plan: { type: 'tuya', steps: steps(lights, false) } });
  for (const [value, word] of [[true, 'on'], [false, 'off']] as const) {
    add({ id: `lights.outside.${word}`, label: `Outside lights ${word}`, kind: 'lights', group: 'Lights', target: 'outside', icon: value ? 'light-on' : 'light-off',
      needsConfirm: false, sensitive: false, ...groupAvailability(config, outside.map(gang => gang.row), remembered, missing ?? 'No outside lights in the home inventory'),
      plan: { type: 'tuya', steps: steps(outside, value) } });
  }
  for (const gang of gangs) {
    for (const [value, word] of [[true, 'on'], [false, 'off']] as const) {
      add({ id: `${gang.light ? 'light' : 'switch'}.${gang.slug}.${word}`, label: `${gang.label} ${word}`, kind: gang.light ? 'light' : 'switch',
        group: gang.light ? 'Lights' : 'Switches', target: `${gang.deviceId}:${gang.code}`, icon: value ? 'light-on' : 'light-off', needsConfirm: false, sensitive: false,
        ...rowAvailability(config, gang.row, remembered), plan: { type: 'tuya', steps: [{ deviceId: gang.deviceId, code: gang.code, value, label: gang.label }] } });
    }
  }

  // Curtains: `control: open | close | stop` through the bridge (homectl curtain / curtain2).
  for (const word of ['open', 'close'] as const) {
    add({ id: `curtains.all.${word}`, label: `All curtains ${word}`, kind: 'curtains', group: 'Curtains', target: 'all', icon: `curtain-${word}`, needsConfirm: false, sensitive: false,
      ...groupAvailability(config, curtains.map(curtain => curtain.row), remembered, missing ?? 'No curtains in the home inventory'),
      plan: { type: 'tuya', steps: curtains.map(curtain => ({ deviceId: curtain.deviceId, code: 'control', value: word, label: curtain.label })) } });
  }
  for (const curtain of curtains) {
    for (const word of ['open', 'close', 'stop'] as const) {
      add({ id: `curtain.${curtain.slug}.${word}`, label: `${curtain.label} ${word}`, kind: 'curtain', group: 'Curtains', target: curtain.deviceId, icon: `curtain-${word}`,
        needsConfirm: false, sensitive: false, ...rowAvailability(config, curtain.row, remembered),
        plan: { type: 'tuya', steps: [{ deviceId: curtain.deviceId, code: 'control', value: word, label: curtain.label }] } });
    }
  }

  // AC: IR through the bridge's acctl. Power is a toggle on the unit; acctl tracks what it last did.
  const acAvailability = !config.bridge ? { available: false, reason: 'No home bridge configured on this helm' }
    : inventory.ac.ok ? { available: true, reason: 'Sent by IR; the AC does not report back' } : { available: false, reason: inventory.ac.error };
  for (const [id, label, command, icon] of [
    ['ac.off', 'AC off', { action: 'off' }, 'ac-off'],
    ['ac.on', 'AC on', { action: 'on' }, 'ac-on'],
    ['ac.cool', 'AC on · cool', { action: 'on', mode: 'cool' }, 'ac-on'],
    ['ac.heat', 'AC on · heat', { action: 'on', mode: 'heat' }, 'ac-on'],
  ] as const) {
    add({ id, label, kind: 'ac', group: 'Climate', target: 'living-room-ac', icon, needsConfirm: false, sensitive: false, ...acAvailability, plan: { type: 'ac', command: { ...command } } });
  }

  // TV over the Samsung LAN backend.
  for (const [id, label, command, value, icon] of [
    ['tv.off', 'TV off', 'power_off', undefined, 'tv-off'],
    ['tv.on', 'TV on', 'power_on', undefined, 'tv-on'],
    ['tv.mute', 'TV mute', 'mute', true, 'volume-mute'],
    ['tv.unmute', 'TV unmute', 'mute', false, 'volume-up'],
  ] as const) {
    const availability = !config.bridge ? { available: false, reason: 'No home bridge configured on this helm' }
      : !inventory.tv.ok ? { available: true, reason: `TV status unknown: ${inventory.tv.error}` }
      : !inventory.tv.available ? { available: false, reason: 'TV backend reports it unavailable' }
      : !inventory.tv.commands.includes(command) ? { available: false, reason: 'The TV does not offer this command' }
      : { available: true, reason: null };
    add({ id, label, kind: 'tv', group: 'TV', target: 'samsung-tv', icon, needsConfirm: false, sensitive: false, ...availability,
      plan: { type: 'tv', command, ...(value === undefined ? {} : { value }) } });
  }

  // IR audio: one action per learned key, only when the IR inventory lists it.
  if (config.bridge && inventory.ir.ok) {
    for (const remote of inventory.ir.remotes.filter(row => row.kind === 'audio' && row.available)) {
      for (const key of remote.keys) {
        add({ id: `audio.${irKeySlug(key)}`, label: `${remote.name.slice(0, 30)} ${irKeyLabel(key)}`, kind: 'audio', group: 'Audio', target: remote.id,
          icon: irKeySlug(key) === 'mute' ? 'volume-mute' : irKeySlug(key) === 'volume-down' ? 'volume-down' : 'volume-up', needsConfirm: false, sensitive: false,
          available: true, reason: 'Sent by IR; no read-back', plan: { type: 'ir', deviceId: remote.id, key } });
      }
    }
  }

  // The existing goodbye routine (home-goodbye): full mode runs its occupancy guard first.
  for (const [id, label, lightsOnly] of [['routine.goodbye', 'Goodbye (lights, AC, TV off)', false], ['routine.goodbye-lights', 'Goodbye · lights only', true]] as const) {
    add({ id, label, kind: 'routine', group: 'Routines', target: 'goodbye', icon: 'routine', needsConfirm: !lightsOnly, sensitive: false,
      available: config.goodbye, reason: config.goodbye ? null : 'TILLER_GOODBYE is not configured on this helm', plan: { type: 'goodbye', lightsOnly } });
  }
  return out;
}

// ------------------------------------------------------------------ principals

export type NearHomeMode = 'off' | 'reported' | 'tracked';
export const NEAR_HOME_MODES: readonly NearHomeMode[] = ['off', 'reported', 'tracked'];

/** Who is asking. Built by the routes from a session, an action key or a SmartThings grant. */
export type Principal = {
  kind: 'session' | 'key' | 'smartthings';
  /** Rate-limit and idempotency scope; never a secret. */
  id: string;
  label: string;
  source: string;
  /** Gate ids this principal may open (`auto` included explicitly). */
  gates: readonly GateRequest[];
  /** Null = every non-gate kind. */
  kinds: readonly ActionKind[] | null;
  nearHome: NearHomeMode;
  /** Null = only the per-gate 15 s cooldown applies. */
  gateBudgetPerHour: number | null;
  /** Raise a phone notification when this principal opens a gate. */
  notifyOnGate: boolean;
  /**
   * A location sent with this principal's own request is as trustworthy as the principal itself:
   * true for the owner's session (which could open a gate anyway), false for an action key.
   */
  trustsReportedLocation: boolean;
};

const ALL_GATES: readonly GateRequest[] = ['btzet', 'shlomi', 'trio', 'auto'];
/** Session sources that mean "a shortcut, routine or tile ran this", not a person tapping in the app. */
export const UNATTENDED_SOURCES = new Set(['shortcut', 'routine', 'tile', 'broadcast', 'tasker', 'macrodroid', 'automation']);

export function sessionPrincipal(source: string, settings: ActionSettings): Principal {
  return { kind: 'session', id: 'session', label: 'Owner session', source, gates: ALL_GATES, kinds: null,
    nearHome: UNATTENDED_SOURCES.has(source) ? settings.unattendedSessionGatesNearHome : 'off', gateBudgetPerHour: null, notifyOnGate: false,
    trustsReportedLocation: true };
}

export function permission(principal: Principal, action: Pick<ActionDef, 'kind' | 'plan'>): string | null {
  if (action.kind === 'gate') {
    const gate = (action.plan as { gate: GateRequest }).gate;
    return principal.gates.includes(gate) ? null : `${principal.label} is not allowed to open this gate`;
  }
  if (principal.kinds && !principal.kinds.includes(action.kind)) return `${principal.label} is not allowed to run ${action.kind} actions`;
  return null;
}

// ------------------------------------------------------------------ action keys

export type ActionKeyRecord = {
  id: string; label: string; createdAt: number; lastUsedAt: number | null; revokedAt: number | null;
  gates: GateRequest[]; kinds: ActionKind[] | null; nearHome: NearHomeMode; gateBudgetPerHour: number;
};
type StoredKey = ActionKeyRecord & { hash: string };
export type ActionKeyInput = { label?: unknown; gates?: unknown; kinds?: unknown; nearHome?: unknown; gateBudgetPerHour?: unknown };

export class ActionError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'invalid') { super(message); }
}

const KEY_PREFIX = 'tak1';
const KEY_PATTERN = /^tak1\.([a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/;

/** Durable JSON write: temp file, fsync, rename, fsync the directory (same discipline as AutomationStore). */
export function writeDurable(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  const fd = openSync(temp, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file);
  const directory = openSync(path.dirname(file), 'r'); try { fsyncSync(directory); } finally { closeSync(directory); }
}

function parseGates(input: unknown): GateRequest[] {
  if (input == null) return [];
  if (input === 'all') return [...ALL_GATES];
  if (!Array.isArray(input) || input.length > 4 || input.some(gate => gate !== 'auto' && !isGateId(gate))) throw new ActionError('gates must be "all" or a list of btzet, shlomi, trio, auto.');
  return [...new Set(input as GateRequest[])];
}
function parseKinds(input: unknown): ActionKind[] | null {
  if (input == null) return null;
  if (!Array.isArray(input) || !input.length || input.some(kind => kind === 'gate' || !ACTION_KINDS.includes(kind))) throw new ActionError('kinds must be a non-empty list of non-gate action kinds (gates are granted with "gates").');
  return [...new Set(input as ActionKind[])];
}
function parseNearHome(input: unknown, fallback: NearHomeMode): NearHomeMode {
  if (input == null) return fallback;
  if (!NEAR_HOME_MODES.includes(input as NearHomeMode)) throw new ActionError('nearHome must be off, reported or tracked.');
  return input as NearHomeMode;
}
function parseBudget(input: unknown, fallback: number): number {
  if (input == null) return fallback;
  if (!Number.isInteger(input) || (input as number) < 1 || (input as number) > 60) throw new ActionError('gateBudgetPerHour must be an integer from 1 to 60.');
  return input as number;
}
function parseLabel(input: unknown): string {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > 60) throw new ActionError('Give the key a label of 1-60 characters, e.g. "Tasker on S23+".');
  return input.trim();
}

/**
 * Revocable, scoped credentials for automation that has no phone session (Tasker HTTP, MacroDroid,
 * the app's broadcast API, scripts). A key is `tak1.<id>.<secret>`: it can never verify as a session
 * (`ts1`, four parts) or a scoped deploy token (`ts2`, five parts), and a session never verifies as a
 * key. Only an HMAC of the key is stored, so the state file alone does not open anything. Gates are
 * a separate, explicit grant per key; a key minted without `gates` cannot open one.
 */
export class ActionKeyStore {
  private keys: StoredKey[];
  private touched = new Map<string, number>();
  constructor(private readonly file: string, private readonly pepper: string, private readonly now: () => number = Date.now) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw?.version !== 1 || !Array.isArray(raw.keys)) throw new Error('Unsupported action key file.');
      this.keys = raw.keys;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.keys = [];
    }
  }
  private hash(token: string): string {
    return createHmac('sha256', this.pepper).update(`tiller-action-key\u0000${token}`).digest('hex');
  }
  private save(): void { writeDurable(this.file, { version: 1, keys: this.keys }); }
  private public(key: StoredKey): ActionKeyRecord {
    const { hash: _hash, ...rest } = key;
    return structuredClone(rest);
  }
  list(): ActionKeyRecord[] { return this.keys.map(key => this.public(key)); }
  mint(input: ActionKeyInput): { key: ActionKeyRecord; token: string } {
    if (this.pepper.length < 16) throw new ActionError('This helm has no signing secret; action keys are disabled.', 503, 'unavailable');
    const label = parseLabel(input.label);
    if (this.keys.filter(key => !key.revokedAt).length >= 20) throw new ActionError('Maximum 20 active action keys. Revoke one first.', 409, 'limit');
    const gates = parseGates(input.gates);
    const id = randomBytes(6).toString('hex');
    const token = `${KEY_PREFIX}.${id}.${randomBytes(32).toString('base64url')}`;
    const record: StoredKey = { id, label, createdAt: this.now(), lastUsedAt: null, revokedAt: null, gates, kinds: parseKinds(input.kinds),
      // A key that may open gates defaults to the safer server-tracked location check.
      nearHome: parseNearHome(input.nearHome, gates.length ? 'tracked' : 'off'), gateBudgetPerHour: parseBudget(input.gateBudgetPerHour, 6), hash: this.hash(token) };
    this.keys.push(record);
    this.save();
    return { key: this.public(record), token };
  }
  update(id: string, input: ActionKeyInput): ActionKeyRecord {
    const key = this.keys.find(row => row.id === id && !row.revokedAt);
    if (!key) throw new ActionError('Action key not found.', 404, 'not-found');
    if (input.label != null) key.label = parseLabel(input.label);
    if (input.gates !== undefined) key.gates = parseGates(input.gates);
    if (input.kinds !== undefined) key.kinds = parseKinds(input.kinds);
    if (input.nearHome != null) key.nearHome = parseNearHome(input.nearHome, key.nearHome);
    if (input.gateBudgetPerHour != null) key.gateBudgetPerHour = parseBudget(input.gateBudgetPerHour, key.gateBudgetPerHour);
    this.save();
    return this.public(key);
  }
  revoke(id: string): ActionKeyRecord {
    const key = this.keys.find(row => row.id === id && !row.revokedAt);
    if (!key) throw new ActionError('Action key not found.', 404, 'not-found');
    key.revokedAt = this.now();
    // Revoked rows are kept (without their hash) so the audit trail still has a label.
    key.hash = '';
    this.keys = this.keys.filter(row => !row.revokedAt || this.now() - row.revokedAt < 90 * 86_400_000);
    this.save();
    return this.public(key);
  }
  /** The live key a bearer token names, or null. Constant-time on the stored HMAC. */
  verify(token: string | null | undefined): ActionKeyRecord | null {
    const match = token ? KEY_PATTERN.exec(token) : null;
    if (!match || this.pepper.length < 16) return null;
    const key = this.keys.find(row => row.id === match[1] && !row.revokedAt && row.hash);
    if (!key) return null;
    const presented = Buffer.from(this.hash(token!), 'hex');
    const stored = Buffer.from(key.hash, 'hex');
    if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return null;
    // Usage time is informative; write it at most once a minute per key.
    const now = this.now();
    key.lastUsedAt = now;
    if (now - (this.touched.get(key.id) ?? -Infinity) > 60_000) {
      this.touched.set(key.id, now);
      try { this.save(); } catch { /* a full disk must not refuse a valid key */ }
    }
    return this.public(key);
  }
}

export function keyPrincipal(key: ActionKeyRecord, source: string): Principal {
  return { kind: 'key', id: `key:${key.id}`, label: `Key “${key.label}”`, source, gates: key.gates, kinds: key.kinds,
    nearHome: key.nearHome, gateBudgetPerHour: key.gateBudgetPerHour, notifyOnGate: true, trustsReportedLocation: false };
}

// ------------------------------------------------------------------ settings

export type HomeLocation = { latitude: number; longitude: number; radiusMeters: number };
export type ActionSettings = { home: HomeLocation | null; unattendedSessionGatesNearHome: NearHomeMode };

export function parseHomeLocation(input: unknown): HomeLocation {
  const row = input as Record<string, unknown> | null;
  const ok = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
  if (!row || typeof row !== 'object' || !ok(row.latitude, -90, 90) || !ok(row.longitude, -180, 180) || !ok(row.radiusMeters ?? 300, 50, 5000)) {
    throw new ActionError('home needs latitude, longitude and radiusMeters (50-5000).');
  }
  return { latitude: row.latitude as number, longitude: row.longitude as number, radiusMeters: (row.radiusMeters as number | undefined) ?? 300 };
}

/** `TILLER_HOME_LOCATION="lat,lon[,radius]"` seeds the home point until the owner sets one. */
export function envHomeLocation(env: NodeJS.ProcessEnv = process.env): HomeLocation | null {
  const parts = (env.TILLER_HOME_LOCATION ?? '').split(',').map(part => Number(part.trim()));
  if (parts.length < 2 || parts.some(part => !Number.isFinite(part))) return null;
  try { return parseHomeLocation({ latitude: parts[0], longitude: parts[1], radiusMeters: parts[2] ?? 300 }); } catch { return null; }
}

export class ActionSettingsStore {
  private value: ActionSettings;
  constructor(private readonly file: string, private readonly fallbackHome: HomeLocation | null = null) {
    let stored: Partial<ActionSettings> = {};
    try { stored = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.value = {
      home: stored.home ? parseHomeLocation(stored.home) : null,
      unattendedSessionGatesNearHome: NEAR_HOME_MODES.includes(stored.unattendedSessionGatesNearHome as NearHomeMode) ? stored.unattendedSessionGatesNearHome as NearHomeMode : 'off',
    };
  }
  get(): ActionSettings { return { ...structuredClone(this.value), home: this.value.home ?? this.fallbackHome }; }
  update(input: Record<string, unknown>): ActionSettings {
    if (!input || typeof input !== 'object') throw new ActionError('Expected an object.');
    const next = structuredClone(this.value);
    if ('home' in input) next.home = input.home === null ? null : parseHomeLocation(input.home);
    if (input.unattendedSessionGatesNearHome != null) next.unattendedSessionGatesNearHome = parseNearHome(input.unattendedSessionGatesNearHome, next.unattendedSessionGatesNearHome);
    this.value = next;
    writeDurable(this.file, { version: 1, ...next });
    return this.get();
  }
}

// ------------------------------------------------------------------ near home

export type LocationFix = { latitude: number; longitude: number; accuracy: number; at: number };
export type TrackedFix = LocationFix & { deviceId: string };

export function parseReportedLocation(input: unknown, now: number): LocationFix | null {
  if (input == null) return null;
  const row = input as Record<string, unknown>;
  const ok = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
  if (typeof row !== 'object' || !ok(row.latitude, -90, 90) || !ok(row.longitude, -180, 180) || !ok(row.accuracy, 0, 100_000) || !ok(row.at, now - 86_400_000, now + 60_000)) {
    throw new ActionError('location needs latitude, longitude, accuracy (m) and at (epoch ms).');
  }
  return { latitude: row.latitude as number, longitude: row.longitude as number, accuracy: row.accuracy as number, at: row.at as number };
}

const NEAR_HOME_MAX_AGE_MS = 10 * 60_000;
const NEAR_HOME_MAX_ACCURACY_M = 250;

/**
 * Null when the principal's near-home rule is satisfied, else the refusal reason. `reported` accepts
 * a location the caller sent with the request (an accident guard: whoever holds the credential can
 * also invent coordinates); `tracked` accepts only a fix the phone uploaded through its own session
 * to the automation store, which a leaked action key cannot forge.
 */
export function nearHomeRefusal(mode: NearHomeMode, home: HomeLocation | null, reported: LocationFix | null, tracked: TrackedFix | null, now: number,
  trustReported = false): string | null {
  if (mode === 'off') return null;
  if (!home) return 'This action requires the phone near home, but no home location is set (Settings › Actions › Home location).';
  const candidates = mode === 'reported' || trustReported ? [reported, tracked] : [tracked];
  let best: string | null = null;
  for (const fix of candidates) {
    if (!fix) continue;
    if (now - fix.at > NEAR_HOME_MAX_AGE_MS) { best ??= 'The latest phone location is too old to prove the phone is near home.'; continue; }
    if (fix.accuracy > NEAR_HOME_MAX_ACCURACY_M) { best ??= 'The phone location is too imprecise to prove it is near home.'; continue; }
    const distance = distanceMeters(fix.latitude, fix.longitude, home.latitude, home.longitude);
    if (distance <= home.radiusMeters) return null;
    best = `The phone is about ${Math.round(distance)} m from home (limit ${home.radiusMeters} m).`;
  }
  return best ?? (mode === 'tracked' && !trustReported
    ? 'No recent phone location on the helm. Turn on Automations › Use location on the phone, or relax this key’s near-home rule.'
    : 'No phone location came with the request (grant Tiller location access) and the helm has none that is recent.');
}

// ------------------------------------------------------------------ audit

export type AuditEntry = {
  at: number; requestId: string; actionId: string; kind: string; principal: string; label: string; source: string;
  outcome: 'ok' | 'partial' | 'failed' | 'refused' | 'running'; http: number; detail: string | null; ms: number;
};

/** Append-only JSON lines, one per finished or refused run; rotated once past ~512 KB. */
export class ActionAudit {
  constructor(private readonly file: string, private readonly maxBytes = 512 * 1024) {}
  record(entry: AuditEntry): void {
    const line = JSON.stringify(entry);
    console.log(`[action] ${entry.outcome} ${entry.actionId} by ${entry.principal} via ${entry.source} (${entry.http}${entry.detail ? `: ${entry.detail.slice(0, 120)}` : ''})`);
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      try { if (statSync(this.file).size > this.maxBytes) renameSync(this.file, `${this.file}.1`); } catch { /* first entry */ }
      appendFileSync(this.file, `${line}\n`, { mode: 0o600 });
    } catch (error) { console.error(`[action] audit write failed: ${(error as Error).message}`); }
  }
  recent(limit = 50): AuditEntry[] {
    try {
      return readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean).slice(-Math.min(Math.max(limit, 1), 500))
        .map(line => { try { return JSON.parse(line) as AuditEntry; } catch { return null; } }).filter((row): row is AuditEntry => row !== null).reverse();
    } catch { return []; }
  }
}

// ------------------------------------------------------------------ limits

export class SlidingWindow {
  private hits = new Map<string, number[]>();
  /** Records the hit only when it fits. */
  take(key: string, max: number, windowMs: number, now: number): { ok: true } | { ok: false; retryAfterMs: number } {
    const kept = (this.hits.get(key) ?? []).filter(at => now - at < windowMs);
    if (kept.length >= max) { this.hits.set(key, kept); return { ok: false, retryAfterMs: windowMs - (now - kept[0]) }; }
    kept.push(now);
    this.hits.set(key, kept);
    if (this.hits.size > 2000) for (const [name, list] of this.hits) if (!list.some(at => now - at < windowMs)) this.hits.delete(name);
    return { ok: true };
  }
}

const RUNS_PER_MINUTE: Record<Principal['kind'], number> = { session: 40, key: 20, smartthings: 60 };
/**
 * A key or SmartThings link that is refused at a gate (no grant, away from home, budget spent) or
 * whose open fails is the first sign of a leaked credential, so it notifies too; one such notice per
 * principal per window, so a looping automation cannot turn refusals into a storm.
 */
const GATE_NOTICE_WINDOW_MS = 10 * 60_000;


// ------------------------------------------------------------------ service

export type StepResult = { label: string; ok: boolean; detail: string | null };
export type RunOutcome = {
  ok: boolean;
  status: 'command-accepted' | 'partial' | 'failed' | 'refused' | 'running';
  http: number;
  actionId: string; label: string; kind: ActionKind; requestId: string;
  physicalVerified: false;
  detail: string | null;
  steps: StepResult[];
  startedAt: number; finishedAt: number | null;
  replayed?: boolean;
  /** Seconds a refused (429) caller should wait. */
  retryAfterS?: number;
};

export type ActionExecutors = {
  /** index.ts `tuyaCommand`: LAN first, then the bridge. Null when no bridge is configured. */
  tuya: ((deviceId: string, code: string, value: unknown) => Promise<{ status: number; body: unknown }>) | null;
  /** index.ts `openGate`: its audit line plus the shared PalGate opener and its 15 s per-gate cooldown. */
  gate: ((gate: GateId, via: string) => Promise<{ status: string; gate: GateId }>) | null;
  /** relay-tuya-bridge base URL for `/ac`, `/tv`, `/ir`. Empty = no bridge. */
  bridgeUrl: string;
  /** TILLER_GOODBYE (e.g. "ssh host home-goodbye"); empty = not configured. */
  goodbyeCommand: string;
  devices: (() => Promise<{ devices: DeviceRow[] }>) | null;
  fetcher?: typeof fetch;
  execFile?: (bin: string, args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string }>;
  notify?: (payload: { title: string; body: string; tag: string }) => void;
  trackedLocation?: () => TrackedFix | null;
};

export type RunRequest = { requestId?: string; confirm?: boolean; location?: LocationFix | null; waitMs?: number };
type Execution = { steps: StepResult[]; refusal?: { http: number; detail: string; retryAfterS?: number } };
type CacheSlot<T> = { at: number; value: T | null; inflight: Promise<T> | null };
type RunEntry = { actionId: string; label: string; kind: ActionKind; requestId: string; at: number; outcome: Promise<RunOutcome>; settled: RunOutcome | null };

function defaultExecFile(bin: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string }> {
  return new Promise(resolve => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (!error) { resolve({ code: 0, stdout: String(stdout ?? '') }); return; }
      const code = (error as { code?: unknown }).code;
      resolve({ code: typeof code === 'number' ? code : 1, stdout: String(stdout ?? '') });
    });
  });
}

const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;
export function validRequestId(value: unknown): value is string { return typeof value === 'string' && REQUEST_ID.test(value); }
const PENDING = { ok: false as const, error: 'status still loading' };
const EMPTY_INVENTORY: Inventory = { devices: PENDING, tv: PENDING, ir: PENDING, ac: PENDING };

export class ActionService {
  private readonly fetcher: typeof fetch;
  private readonly exec: NonNullable<ActionExecutors['execFile']>;
  private readonly devicesSlot: CacheSlot<Inventory['devices']> = { at: 0, value: null, inflight: null };
  private readonly tvSlot: CacheSlot<Inventory['tv']> = { at: 0, value: null, inflight: null };
  private readonly irSlot: CacheSlot<Inventory['ir']> = { at: 0, value: null, inflight: null };
  private readonly acSlot: CacheSlot<Inventory['ac']> = { at: 0, value: null, inflight: null };
  private readonly runs = new Map<string, RunEntry>();
  private readonly limits = new SlidingWindow();
  private readonly inFlight = new Map<string, Promise<Execution>>();

  constructor(
    private readonly executors: ActionExecutors,
    readonly keys: ActionKeyStore,
    readonly settings: ActionSettingsStore,
    readonly audit: ActionAudit,
    private readonly now: () => number = Date.now,
    /** Where the last answering device list is kept (structure only), so ids survive a restart while the bridge is down. */
    private readonly knownDevicesFile: string | null = null,
  ) {
    this.fetcher = executors.fetcher ?? fetch;
    this.exec = executors.execFile ?? defaultExecFile;
  }

  config(): CatalogConfig {
    return { tuya: Boolean(this.executors.tuya), bridge: Boolean(this.executors.bridgeUrl), gates: Boolean(this.executors.gate), goodbye: Boolean(this.executors.goodbyeCommand.trim()) };
  }

  /** Why this plan cannot run on this helm at all (missing executor), or null. */
  private unconfigured(plan: Plan): string | null {
    const config = this.config();
    switch (plan.type) {
      case 'gate': return config.gates ? null : 'Gates are not available on this helm';
      case 'tuya': return config.tuya ? null : 'No home bridge configured on this helm';
      case 'ac': case 'tv': case 'ir': return config.bridge ? null : 'No home bridge configured on this helm';
      case 'goodbye': return config.goodbye ? null : 'TILLER_GOODBYE is not configured on this helm';
    }
  }

  // ---------------------------------------------------------------- inventory

  private bridge(pathname: string): string { return `${this.executors.bridgeUrl.replace(/\/$/, '')}${pathname}`; }

  private async loadDevices(): Promise<Inventory['devices']> {
    if (!this.executors.devices) return { ok: false, error: 'no home bridge' };
    try {
      const body = await this.executors.devices();
      if (!Array.isArray(body?.devices)) throw new Error('no device list');
      const rows = body.devices.filter(row => row && typeof row.id === 'string');
      this.remember(rows);
      return { ok: true, rows };
    } catch (error) {
      const why = `home inventory unavailable: ${(error as Error).message.slice(0, 80)}`;
      const known = this.recall();
      return known ? { ok: true, rows: known, remembered: why } : { ok: false, error: why };
    }
  }

  /** The shape of the house, never its state: ids, names, kinds, gangs and control codes. */
  private remember(rows: DeviceRow[]): void {
    if (!this.knownDevicesFile) return;
    const shape = rows.map(row => ({ id: row.id, name: row.name, tuyaName: row.tuyaName, category: row.category, kind: row.kind,
      gangs: Array.isArray(row.gangs) ? row.gangs.map(gang => ({ code: gang.code, name: gang.name })) : undefined,
      controls: Array.isArray(row.controls) ? row.controls.map(control => ({ code: control.code, type: control.type })) : undefined }));
    const text = JSON.stringify(shape);
    if (text === this.knownText) return;
    try { writeDurable(this.knownDevicesFile, { version: 1, at: this.now(), rows: shape }); this.knownText = text; } catch { /* the live list still works */ }
  }
  private knownText: string | null = null;

  private recall(): DeviceRow[] | null {
    if (!this.knownDevicesFile) return null;
    try {
      const stored = JSON.parse(readFileSync(this.knownDevicesFile, 'utf8')) as { version?: number; rows?: DeviceRow[] };
      return stored.version === 1 && Array.isArray(stored.rows) ? stored.rows.filter(row => row && typeof row.id === 'string') : null;
    } catch { return null; }
  }
  private async loadTv(): Promise<Inventory['tv']> {
    if (!this.executors.bridgeUrl) return { ok: false, error: 'no home bridge' };
    try {
      const response = await this.fetcher(this.bridge('/tv'), { redirect: 'error', signal: AbortSignal.timeout(20_000) });
      const body = await response.json() as Record<string, unknown>;
      if (!response.ok || body.id !== 'samsung-tv') throw new Error('bad TV status');
      const commands = Array.isArray(body.commands) ? body.commands.map(row => typeof row === 'string' ? row : (row as { id?: unknown })?.id).filter((id): id is string => typeof id === 'string') : [];
      return { ok: true, available: body.available === true, power: String(body.power ?? 'unknown'), commands };
    } catch { return { ok: false, error: 'TV backend unreachable' }; }
  }
  private async loadIr(): Promise<Inventory['ir']> {
    if (!this.executors.bridgeUrl) return { ok: false, error: 'no home bridge' };
    try {
      const response = await this.fetcher(this.bridge('/ir'), { redirect: 'error', signal: AbortSignal.timeout(18_000) });
      const body = await response.json() as { remotes?: unknown };
      if (!response.ok || !Array.isArray(body.remotes)) throw new Error('bad IR inventory');
      const remotes = (body.remotes as Record<string, unknown>[])
        .filter(row => row && typeof row.id === 'string' && /^[a-z0-9]{20,25}$/.test(row.id) && typeof row.name === 'string' && Array.isArray(row.keys))
        .map(row => ({ id: row.id as string, name: row.name as string, kind: String(row.kind), available: row.available === true,
          keys: (row.keys as unknown[]).filter((key): key is string => typeof key === 'string' && /^[A-Za-z0-9_+\-]{1,40}$/.test(key)).slice(0, 64) }));
      return { ok: true, remotes };
    } catch { return { ok: false, error: 'IR inventory unavailable' }; }
  }
  private async loadAc(): Promise<Inventory['ac']> {
    if (!this.executors.bridgeUrl) return { ok: false, error: 'no home bridge' };
    try {
      const response = await this.fetcher(this.bridge('/ac'), { redirect: 'error', signal: AbortSignal.timeout(30_000) });
      const body = await response.json() as Record<string, unknown>;
      if (!response.ok || typeof body.mode !== 'string') throw new Error('bad AC state');
      return { ok: true, power: String(body.power ?? 'unknown'), mode: body.mode };
    } catch { return { ok: false, error: 'AC control unavailable (home bridge or blaster)' }; }
  }

  /**
   * Stale-while-revalidate: answers from the cache at once and refreshes behind it. Until a source has
   * answered once, a read waits at most `deadlineMs` and then reads as "still loading".
   */
  private async read<T>(slot: CacheSlot<T>, ttlMs: number, load: () => Promise<T>, deadlineMs: number, pending: T): Promise<T> {
    if (!slot.inflight && (slot.value === null || this.now() - slot.at > ttlMs)) {
      slot.inflight = load().then(value => { slot.value = value; slot.at = this.now(); return value; }).finally(() => { slot.inflight = null; });
    }
    if (slot.value !== null) return slot.value;
    if (!slot.inflight || deadlineMs <= 0) return pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<T>(resolve => { timer = setTimeout(() => resolve(pending), deadlineMs); timer.unref?.(); });
    try { return await Promise.race([slot.inflight, timeout]); } finally { if (timer) clearTimeout(timer); }
  }

  async inventory(deadlineMs = 4_000): Promise<Inventory> {
    const [devices, tv, ir, ac] = await Promise.all([
      this.read(this.devicesSlot, 60_000, () => this.loadDevices(), deadlineMs, EMPTY_INVENTORY.devices),
      this.read(this.tvSlot, 120_000, () => this.loadTv(), deadlineMs, EMPTY_INVENTORY.tv),
      this.read(this.irSlot, 300_000, () => this.loadIr(), deadlineMs, EMPTY_INVENTORY.ir),
      this.read(this.acSlot, 300_000, () => this.loadAc(), deadlineMs, EMPTY_INVENTORY.ac),
    ]);
    return { devices, tv, ir, ac };
  }

  /** The catalog with its plans, for in-process consumers (the SmartThings connector). */
  async defs(deadlineMs?: number): Promise<ActionDef[]> {
    return buildCatalog(await this.inventory(deadlineMs), this.config());
  }

  async catalog(principal: Principal, deadlineMs?: number): Promise<CatalogEntry[]> {
    return buildCatalog(await this.inventory(deadlineMs), this.config()).map(({ plan, ...entry }) => {
      const refusal = permission(principal, { kind: entry.kind, plan });
      return { ...entry, permitted: refusal === null, permittedReason: refusal };
    });
  }

  /**
   * Answers from the cache; device actions are built from the inventory, so until it has answered
   * once a run waits for it (up to 8 s) instead of running an empty plan. An id the cache does not
   * know gets one more, shorter look.
   */
  async find(id: string): Promise<ActionDef | null> {
    const canonical = ACTION_ALIASES[id] ?? id;
    const known = buildCatalog(await this.inventory(this.devicesSlot.value === null ? 8_000 : 0), this.config()).find(def => def.id === canonical);
    if (known) return known;
    return buildCatalog(await this.inventory(2_500), this.config()).find(def => def.id === canonical) ?? null;
  }

  // ---------------------------------------------------------------- run

  /** A run already started under this request id by this principal (for polling a 202). */
  lookup(principal: Principal, requestId: string): RunOutcome | 'running' | null {
    const entry = this.runs.get(`${principal.id}\u0000${requestId}`);
    return entry ? entry.settled ?? 'running' : null;
  }

  async run(principal: Principal, id: string, request: RunRequest = {}): Promise<RunOutcome> {
    const startedAt = this.now();
    const requestId = request.requestId ?? randomUUID();
    const def = await this.find(id);
    const actionId = def?.id ?? ACTION_ALIASES[id] ?? id;
    const refuse = (http: number, detail: string, retryAfterS?: number): RunOutcome => {
      this.audit.record({ at: startedAt, requestId, actionId, kind: def?.kind ?? 'unknown', principal: principal.id, label: principal.label, source: principal.source,
        outcome: 'refused', http, detail, ms: this.now() - startedAt });
      if (def?.kind === 'gate') this.gateNotice(principal, def, 'refused', detail);
      return { ok: false, status: 'refused', http, actionId, label: def?.label ?? id, kind: def?.kind ?? 'routine', requestId, physicalVerified: false,
        detail, steps: [], startedAt, finishedAt: this.now(), ...(retryAfterS ? { retryAfterS } : {}) };
    };
    if (!def) return refuse(404, 'Unknown action. GET /api/actions lists the ids.');

    // Idempotency: the same request id from the same principal answers with the first result.
    const runKey = `${principal.id}\u0000${requestId}`;
    this.pruneRuns();
    const existing = this.runs.get(runKey);
    if (existing) {
      if (existing.actionId !== def.id) return refuse(409, 'This requestId already belongs to another action.');
      return { ...await this.waitFor(existing, request.waitMs), replayed: true };
    }

    const forbidden = permission(principal, def);
    if (forbidden) return refuse(403, forbidden);
    if (def.needsConfirm && request.confirm !== true) return refuse(400, `${def.label} needs an explicit confirm: true.`);
    const missing = this.unconfigured(def.plan) ?? (def.plan.type === 'tuya' && !def.plan.steps.length ? def.reason ?? 'No devices for this action in the home inventory' : null);
    if (missing) return refuse(503, missing);
    const rate = this.limits.take(`run:${principal.id}`, RUNS_PER_MINUTE[principal.kind], 60_000, startedAt);
    if (!rate.ok) return refuse(429, `Too many actions; try again in ${Math.ceil(rate.retryAfterMs / 1000)} s.`, Math.ceil(rate.retryAfterMs / 1000));
    if (def.kind === 'gate') {
      const near = nearHomeRefusal(principal.nearHome, this.settings.get().home, request.location ?? null, this.executors.trackedLocation?.() ?? null, startedAt,
        principal.trustsReportedLocation);
      if (near) return refuse(403, near);
      if (principal.gateBudgetPerHour !== null) {
        const budget = this.limits.take(`gate:${principal.id}`, principal.gateBudgetPerHour, 3_600_000, startedAt);
        if (!budget.ok) return refuse(429, `Gate budget for ${principal.label} used up (${principal.gateBudgetPerHour}/hour); try again in ${Math.ceil(budget.retryAfterMs / 60_000)} min.`, Math.ceil(budget.retryAfterMs / 1000));
      }
    }

    const outcome = this.execute(def, principal).then(({ steps, refusal }): RunOutcome => {
      const okSteps = steps.filter(step => step.ok).length;
      const status: RunOutcome['status'] = refusal ? 'refused' : steps.length && okSteps === steps.length ? 'command-accepted' : okSteps ? 'partial' : 'failed';
      const http = refusal?.http ?? (status === 'command-accepted' ? 200 : 502);
      const detail = refusal?.detail ?? (status === 'command-accepted' ? null
        : steps.filter(step => !step.ok).map(step => `${step.label}: ${step.detail ?? 'failed'}`).join('; ').slice(0, 500) || 'Nothing was confirmed.');
      const result: RunOutcome = { ok: status === 'command-accepted', status, http, actionId: def.id, label: def.label, kind: def.kind, requestId,
        physicalVerified: false, detail, steps, startedAt, finishedAt: this.now(), ...(refusal?.retryAfterS ? { retryAfterS: refusal.retryAfterS } : {}) };
      this.audit.record({ at: startedAt, requestId, actionId: def.id, kind: def.kind, principal: principal.id, label: principal.label, source: principal.source,
        outcome: status === 'command-accepted' ? 'ok' : status, http, detail, ms: this.now() - startedAt });
      if (def.kind === 'gate') this.gateNotice(principal, def, status === 'command-accepted' ? 'sent' : status === 'refused' ? 'refused' : 'failed', detail);
      return result;
    });
    const entry: RunEntry = { actionId: def.id, label: def.label, kind: def.kind, requestId, at: startedAt, outcome, settled: null };
    void outcome.then(result => { entry.settled = result; });
    this.runs.set(runKey, entry);
    return this.waitFor(entry, request.waitMs);
  }

  /** Every gate run by a key or SmartThings reaches the owner's phone: sent always, refused or failed throttled. */
  private gateNotice(principal: Principal, def: Pick<ActionDef, 'label'>, outcome: 'sent' | 'refused' | 'failed', detail: string | null): void {
    if (!principal.notifyOnGate || !this.executors.notify) return;
    if (outcome !== 'sent' && !this.limits.take(`gate-notice:${principal.id}`, 1, GATE_NOTICE_WINDOW_MS, this.now()).ok) return;
    const title = outcome === 'sent' ? `${def.label}: open command sent`
      : outcome === 'refused' ? `${def.label}: refused for ${principal.label}` : `${def.label}: open attempt failed`;
    const body = outcome === 'sent'
      ? `By ${principal.label} via ${principal.source}. PalGate accepted the command; the gate itself does not report back.`
      : `${principal.label} via ${principal.source} tried to open it: ${(detail ?? 'no detail').slice(0, 160)} If that was not you, revoke it in Tiller › Settings › Actions.`;
    try { this.executors.notify({ title, body, tag: 'tiller-action-gate' }); } catch { /* best effort */ }
  }

  private async waitFor(entry: RunEntry, waitMs = 25_000): Promise<RunOutcome> {
    if (entry.settled) return entry.settled;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.min(Math.max(waitMs, 0), 55_000)); timer.unref?.(); });
    const result = await Promise.race([entry.outcome, pending]);
    if (timer) clearTimeout(timer);
    return result ?? { ok: false, status: 'running', http: 202, actionId: entry.actionId, label: entry.label, kind: entry.kind, requestId: entry.requestId,
      physicalVerified: false, detail: `Still running on the helm; poll GET /api/actions/runs/${entry.requestId}.`, steps: [], startedAt: entry.at, finishedAt: null };
  }

  private pruneRuns(): void {
    const now = this.now();
    for (const [key, entry] of this.runs) if (entry.settled && now - entry.at > 15 * 60_000) this.runs.delete(key);
    while (this.runs.size > 1000) this.runs.delete(this.runs.keys().next().value as string);
  }

  /** Identical actions in flight share one physical write (a double tap, a routine firing twice). */
  private execute(def: ActionDef, principal: Principal): Promise<Execution> {
    const current = this.inFlight.get(def.id);
    if (current) return current;
    const started = this.interpret(def, principal).finally(() => this.inFlight.delete(def.id));
    this.inFlight.set(def.id, started);
    return started;
  }

  private async interpret(def: ActionDef, principal: Principal): Promise<Execution> {
    const plan = def.plan;
    switch (plan.type) {
      case 'gate': {
        const gate = resolveGate(plan.gate, new Date(this.now()));
        try {
          const result = await this.executors.gate!(gate, `action ${def.id} by ${principal.id} via ${principal.source}`);
          return { steps: [{ label: GATE_LABELS[gate], ok: result.status === 'command-accepted', detail: plan.gate === 'auto' ? `auto → ${gate}` : null }] };
        } catch (error) {
          const message = (error as Error).message;
          // The shared opener's 15 s per-gate cooldown: someone (any path) just sent this gate a command.
          if (/Wait before trying again/.test(message)) return { steps: [], refusal: { http: 429, detail: message, retryAfterS: 15 } };
          return { steps: [{ label: GATE_LABELS[gate], ok: false, detail: message.slice(0, 200) }] };
        }
      }
      case 'tuya': {
        const steps: StepResult[] = [];
        // Sequential: the zigbee gateway and homectl serialize anyway, and order is what a person expects.
        for (const step of plan.steps) {
          try {
            const { status, body } = await this.executors.tuya!(step.deviceId, step.code, step.value);
            const row = (body ?? {}) as Record<string, unknown>;
            const ok = status >= 200 && status < 300 && row.ok !== false && !row.error;
            const via = typeof row.via === 'string' ? row.via : typeof row.lane === 'string' ? row.lane : null;
            steps.push({ label: step.label, ok, detail: ok ? via : String(row.error ?? `bridge answered ${status}`).slice(0, 160) });
          } catch (error) { steps.push({ label: step.label, ok: false, detail: (error as Error).message.slice(0, 160) }); }
        }
        return { steps };
      }
      case 'ac': return { steps: [await this.bridgeCall('AC', '/ac', plan.command, 45_000, body => body.ok === true)] };
      case 'tv': {
        const requestId = randomUUID();
        const command = { command: plan.command, request_id: requestId, ...(plan.value === undefined ? {} : { value: plan.value }) };
        return { steps: [await this.bridgeCall('TV', '/tv', command, 22_000,
          body => body.ok === true && body.command === plan.command && body.request_id === requestId && body.status === 'command-accepted')] };
      }
      case 'ir': {
        const requestId = randomUUID();
        return { steps: [await this.bridgeCall(def.label, '/ir', { device_id: plan.deviceId, key: plan.key, request_id: requestId }, 20_000,
          body => body.ok === true && body.device_id === plan.deviceId && body.key === plan.key && body.status === 'command-accepted')] };
      }
      case 'goodbye': {
        const [bin, ...args] = this.executors.goodbyeCommand.split(/\s+/).filter(Boolean);
        const { code, stdout } = await this.exec(bin, plan.lightsOnly ? [...args, '--lights-only'] : args, 180_000);
        const summary = stdout.trim().split('\n').slice(-6).join('\n').slice(0, 400);
        // home-goodbye exits 3 when its occupancy guard thinks someone is still home.
        if (code === 3) return { steps: [], refusal: { http: 409, detail: 'Goodbye aborted: someone may still be home (occupancy guard).' } };
        if (code === 0) try { this.executors.notify?.({ title: '🏠 Goodbye mode ran', body: summary, tag: 'tiller-away-done' }); } catch { /* best effort */ }
        return { steps: [{ label: def.label, ok: code === 0, detail: code === 0 ? null : (summary || `exit ${code}`) }] };
      }
    }
  }

  private async bridgeCall(label: string, pathname: string, body: unknown, timeoutMs: number, accepted: (body: Record<string, unknown>) => boolean): Promise<StepResult> {
    try {
      const response = await this.fetcher(this.bridge(pathname), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const answer = await response.json().catch(() => ({})) as Record<string, unknown>;
      if (response.ok && accepted(answer)) return { label, ok: true, detail: null };
      return { label, ok: false, detail: `not confirmed (bridge ${response.status}); physical state unknown, no automatic retry` };
    } catch { return { label, ok: false, detail: 'not confirmed (bridge unreachable); physical state unknown, no automatic retry' }; }
  }
}
