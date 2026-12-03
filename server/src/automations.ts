import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type Condition =
  | { all: Condition[] } | { any: Condition[] }
  | { type: 'bluetooth'; address: string; state: 'connected' | 'disconnected' }
  | { type: 'location'; latitude: number; longitude: number; radiusMeters: number; state: 'inside' | 'outside'; label?: string }
  | { type: 'time'; timezone: string; at?: string; after?: string; before?: string; days?: number[] };
export type AutomationRule = {
  id: string; name: string; deviceId: string; when: Condition; instruction: string; enabled: boolean;
  cooldownSeconds: number; revision: number; createdAt: number; updatedAt: number;
};
type BluetoothDevice = { address: string; name?: string };
export type AutomationDevice = {
  id: string; label: string; timezone: string; enabled: boolean; receivedAt: number;
  capabilities: { bluetooth: boolean; location: boolean }; bluetoothDevices: BluetoothDevice[];
};
type Observation = { at: number; value: boolean };
type DeviceState = { bluetooth: Record<string, Observation>; location?: { at: number; latitude: number; longitude: number; accuracy: number } };
type Match = boolean | null;
type Evaluated = Match | 'uncertain';
type RuleState = { match: Match; lastRunAt?: number; timeSlots?: string[] };
export type AutomationRun = {
  id: string; ruleId: string; ruleName: string; instruction: string; deviceId: string; at: number;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'unknown' | 'skipped';
  threadId?: string; error?: string; finishedAt?: number;
};
type State = { version: 1; rules: AutomationRule[]; devices: AutomationDevice[]; observations: Record<string, DeviceState>; matches: Record<string, RuleState>; eventIds: string[]; runs: AutomationRun[] };
export class AutomationError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
const fail = (message: string): never => { throw new AutomationError(message); };
function object(input: unknown): Record<string, any> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('Expected an object.');
  return input as Record<string, any>;
}
function str(input: unknown, label: string, max = 160): string {
  if (typeof input !== 'string' || !input.trim() || input.length > max) return fail(`Invalid ${label}.`);
  return input.trim();
}
function id(input: unknown): string {
  const value = str(input, 'id', 100);
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) return fail('Invalid id.');
  return value;
}
function bool(input: unknown, label: string): boolean { if (typeof input !== 'boolean') return fail(`Invalid ${label}.`); return input; }
function num(input: unknown, label: string, min: number, max: number): number {
  if (typeof input !== 'number' || !Number.isFinite(input) || input < min || input > max) return fail(`Invalid ${label}.`);
  return input;
}
function timezone(input: unknown): string {
  const value = str(input, 'timezone', 80);
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(0); } catch { return fail('Use an IANA timezone, such as Asia/Jerusalem.'); }
  return value;
}
function address(input: unknown): string {
  const value = str(input, 'Bluetooth address', 17).toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(value)) return fail('Select the exact Bluetooth address from the phone device list.');
  return value;
}
function clock(input: unknown): string {
  if (typeof input !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input)) return fail('Use time in HH:MM format.');
  return input;
}
export function validateCondition(input: unknown, depth = 0, count = { value: 0 }): Condition {
  if (depth > 5 || ++count.value > 40) return fail('Conditions are too complex (maximum 40 conditions, depth 5).');
  const row = object(input);
  if ('all' in row || 'any' in row) {
    if (('all' in row) === ('any' in row) || row.type != null) return fail('Choose exactly one of all, any or a condition type.');
    const op = 'all' in row ? 'all' : 'any';
    if (!Array.isArray(row[op]) || row[op].length < 1 || row[op].length > 20) return fail('A condition group needs 1–20 children.');
    return { [op]: row[op].map((c: unknown) => validateCondition(c, depth + 1, count)) } as Condition;
  }
  switch (row.type) {
    case 'bluetooth':
      if (!['connected', 'disconnected'].includes(row.state)) return fail('Choose connected or disconnected.');
      return { type: 'bluetooth', address: address(row.address), state: row.state };
    case 'location':
      if (!['inside', 'outside'].includes(row.state)) return fail('Choose inside or outside.');
      return { type: 'location', latitude: num(row.latitude, 'latitude', -90, 90), longitude: num(row.longitude, 'longitude', -180, 180),
        radiusMeters: num(row.radiusMeters, 'radius (100–100000 meters)', 100, 100000), state: row.state,
        ...(row.label != null ? { label: str(row.label, 'place label') } : {}) };
    case 'time': {
      if (row.at != null && (row.after != null || row.before != null)) return fail('Choose an exact time or a time window.');
      if (row.at == null && (row.after == null || row.before == null)) return fail('A time window needs after and before.');
      const condition: Extract<Condition, {type: 'time'}> = { type: 'time', timezone: timezone(row.timezone) };
      if (row.at != null) condition.at = clock(row.at);
      else { condition.after = clock(row.after); condition.before = clock(row.before); if (condition.after === condition.before) return fail('Time window start and end must differ.'); }
      if (row.days != null) {
        if (!Array.isArray(row.days) || !row.days.length || row.days.length > 7) return fail('days must be weekday numbers, Sunday=0 through Saturday=6.');
        condition.days = [...new Set<number>(row.days.map((d: unknown) => { const n = num(d, 'weekday', 0, 6); if (!Number.isInteger(n)) return fail('Invalid weekday.'); return n; }))].sort();
      }
      return condition;
    }
    default: return fail('Supported conditions are bluetooth, location and time, combined with all/any.');
  }
}
function paired(input: unknown): BluetoothDevice[] {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > 200) return fail('Invalid Bluetooth device list.');
  return input.map(value => { const row = object(value); return { address: address(row.address), ...(row.name ? { name: str(row.name, 'Bluetooth name') } : {}) }; });
}
export function distanceMeters(a: number, b: number, c: number, d: number): number {
  const rad = Math.PI / 180;
  const h = Math.sin((c-a)*rad/2)**2 + Math.cos(a*rad)*Math.cos(c*rad)*Math.sin((d-b)*rad/2)**2;
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
}
function timeParts(now: number, zone: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)!.value;
  return { time: get('hour') + ':' + get('minute'), day: ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(get('weekday')) };
}
function exactTimeSlots(condition: Condition, now: number): string[] {
  if ('all' in condition || 'any' in condition) return ('all' in condition ? condition.all : condition.any).flatMap(c => exactTimeSlots(c, now));
  if (condition.type !== 'time' || !condition.at || evaluateCondition(condition, undefined, undefined, now) !== true) return [];
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: condition.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return [condition.timezone + ':' + date + ':' + condition.at];
}
/** Unknown is distinct from false: a missing permission or stale fix cannot cause a home action. */
export function evaluateCondition(condition: Condition, device: AutomationDevice | undefined, state: DeviceState | undefined, now: number): Evaluated {
  if ('all' in condition || 'any' in condition) {
    const isAll = 'all' in condition;
    const matches = ('all' in condition ? condition.all : condition.any).map(child => evaluateCondition(child, device, state, now));
    if (matches.includes(!isAll)) return !isAll;
    return matches.includes(null) ? null : matches.includes('uncertain') ? 'uncertain' : isAll;
  }
  if (condition.type === 'time') {
    let { time, day } = timeParts(now, condition.timezone);
    if (condition.at) return (!condition.days || condition.days.includes(day)) && time === condition.at;
    const after = condition.after!, before = condition.before!;
    // The morning part of an overnight window belongs to its starting day.
    if (after > before && time < before) day = (day + 6) % 7;
    return (!condition.days || condition.days.includes(day)) && (after < before ? time >= after && time < before : time >= after || time < before);
  }
  if (!device?.enabled || now - device.receivedAt > 45*60_000) return null;
  if (condition.type === 'bluetooth') {
    if (!device.capabilities.bluetooth) return null;
    const seen = state?.bluetooth[condition.address];
    // The device heartbeat proves its event receiver is still enabled; Bluetooth connections can last for days.
    return seen ? seen.value === (condition.state === 'connected') : null;
  }
  const fix = state?.location;
  if (!device.capabilities.location || !fix || now - fix.at > 10*60_000) return null;
  const distance = distanceMeters(fix.latitude, fix.longitude, condition.latitude, condition.longitude);
  // Do not turn GPS uncertainty at a fence boundary into repeated enter/exit actions.
  if (Math.abs(distance - condition.radiusMeters) <= fix.accuracy) return 'uncertain';
  return (distance < condition.radiusMeters) === (condition.state === 'inside');
}
/** Whether any branch of a condition reads the phone's position. */
export function usesLocation(condition: Condition): boolean {
  if ('all' in condition || 'any' in condition) return ('all' in condition ? condition.all : condition.any).some(usesLocation);
  return condition.type === 'location';
}
/**
 * What a phone must collect for its enabled rules. Location runs only while a rule needs it: with
 * no rules at all the phone held GPS, network and fused requests every 60 s around the clock
 * (725 mAh of GPS in 26 h, owner audit 2026-10-24). A phone reads this from every registration and
 * upload answer; a phone that does not get it (an older helm) keeps location off.
 */
export type DeviceNeeds = { location: boolean };
function empty(): State { return { version: 1, rules: [], devices: [], observations: {}, matches: {}, eventIds: [], runs: [] }; }
export type ExecuteAutomation = (rule: AutomationRule, run: AutomationRun, link: (threadId: string) => void) => Promise<{ status: 'completed' | 'failed' | 'unknown'; error?: string }>;

export class AutomationStore {
  private state: State;
  private active = 0;
  constructor(private readonly file: string, private readonly execute: ExecuteAutomation, private readonly now: () => number = Date.now) {
    try {
      this.state = JSON.parse(readFileSync(file, 'utf8'));
      if (this.state.version !== 1 || !Array.isArray(this.state.rules) || !Array.isArray(this.state.devices) || !Array.isArray(this.state.runs)) throw new Error('Unsupported automation data.');
      // Never replay a possibly executed home action after an unclean shutdown.
      for (const run of this.state.runs) if (run.status === 'running' || run.status === 'queued') {
        run.status = 'unknown'; run.error = 'Server restarted before completion was confirmed. Check the linked chat; this action was not retried.'; run.finishedAt = now();
      }
      this.save();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = empty();
    }
  }
  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + '.tmp';
    writeFileSync(temp, JSON.stringify(this.state), { mode: 0o600 });
    const fd = openSync(temp, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, this.file);
    const directory = openSync(path.dirname(this.file), 'r'); try { fsyncSync(directory); } finally { closeSync(directory); }
  }
  snapshot() { return structuredClone({ rules: this.state.rules, devices: this.state.devices, runs: this.state.runs.slice(-100).reverse() }); }
  /** The freshest position an enabled phone uploaded through its session (read by the actions' near-home check). */
  latestLocation(): { deviceId: string; at: number; latitude: number; longitude: number; accuracy: number } | null {
    let best: { deviceId: string; at: number; latitude: number; longitude: number; accuracy: number } | null = null;
    for (const device of this.state.devices) {
      const fix = device.enabled && device.capabilities.location ? this.state.observations[device.id]?.location : undefined;
      if (fix && (!best || fix.at > best.at)) best = { deviceId: device.id, ...fix };
    }
    return best;
  }
  device(deviceId: unknown): AutomationDevice | undefined { return this.state.devices.find(d => d.id === deviceId); }
  needs(deviceId: unknown): DeviceNeeds {
    return { location: this.state.rules.some(rule => rule.enabled && rule.deviceId === deviceId && usesLocation(rule.when)) };
  }
  /** Every registered phone's needs, to announce the ones a rule change moved. */
  needsByDevice(): Record<string, DeviceNeeds> {
    return Object.fromEntries(this.state.devices.map(device => [device.id, this.needs(device.id)]));
  }
  removeDevice(deviceId: string) {
    if (!this.device(deviceId)) throw new AutomationError('Phone not found.', 404);
    if (this.state.rules.some(rule => rule.deviceId === deviceId) || this.state.runs.some(run => run.deviceId === deviceId && ['queued','running'].includes(run.status))) {
      throw new AutomationError('Delete this phone’s rules and wait for active actions before removing it.', 409);
    }
    this.state.devices = this.state.devices.filter(device => device.id !== deviceId);
    delete this.state.observations[deviceId];
    this.state.eventIds = this.state.eventIds.filter(key => !key.startsWith(deviceId + ':'));
    this.save(); return { deleted: deviceId };
  }
  register(input: unknown) {
    const row = object(input), deviceId = id(row.id), caps = object(row.capabilities);
    const previous = this.device(deviceId);
    if (!previous && this.state.devices.length >= 50) return fail('Too many registered phones.');
    const device: AutomationDevice = { id: deviceId, label: str(row.label, 'phone name'), timezone: timezone(row.timezone), enabled: bool(row.enabled, 'enabled'), receivedAt: this.now(),
      capabilities: { bluetooth: bool(caps.bluetooth, 'Bluetooth capability'), location: bool(caps.location, 'location capability') },
      bluetoothDevices: row.bluetoothDevices == null ? previous?.bluetoothDevices ?? [] : paired(row.bluetoothDevices) };
    const connected = row.connectedBluetooth != null ? paired(row.connectedBluetooth) : undefined;
    const gap = previous != null && this.now() - previous.receivedAt > 45*60_000;
    const baseline = !previous || previous.enabled !== device.enabled || gap || connected != null ||
      previous.capabilities.bluetooth !== device.capabilities.bluetooth || previous.capabilities.location !== device.capabilities.location;
    if (gap || !device.enabled) delete this.state.observations[deviceId];
    const existingState = this.state.observations[deviceId];
    if (existingState) {
      if (!device.capabilities.bluetooth) existingState.bluetooth = {};
      if (!device.capabilities.location) delete existingState.location;
    }
    this.state.devices = this.state.devices.filter(d => d.id !== deviceId).concat(device);
    if (connected && device.enabled && device.capabilities.bluetooth) {
      const observation = this.state.observations[deviceId] ??= { bluetooth: {} };
      for (const bt of device.bluetoothDevices) observation.bluetooth[bt.address] = { at: this.now(), value: connected.some(c => c.address === bt.address) };
      for (const bt of connected) observation.bluetooth[bt.address] = { at: this.now(), value: true };
    }
    // Permission changes establish a baseline. An ordinary heartbeat must not
    // swallow a clock transition that occurs before the next scheduler tick.
    this.evaluate(deviceId, baseline);
    this.save(); this.drain(); return { device: structuredClone(device), needs: this.needs(deviceId) };
  }
  private match(rule: AutomationRule) { return evaluateCondition(rule.when, this.device(rule.deviceId), this.state.observations[rule.deviceId], this.now()); }
  create(input: unknown) {
    const row = object(input), deviceId = id(row.deviceId);
    if (!this.device(deviceId)) return fail('Phone not registered. Enable Automations in Tiller settings on that phone first.');
    const definition = { name: str(row.name, 'automation name'), deviceId, when: validateCondition(row.when), instruction: str(row.instruction, 'Hermes instruction', 12000),
      enabled: row.enabled == null ? true : bool(row.enabled, 'enabled'), cooldownSeconds: row.cooldownSeconds == null ? 60 : num(row.cooldownSeconds, 'cooldown seconds', 10, 86400) };
    const duplicate = this.state.rules.find(r => r.name === definition.name && r.deviceId === deviceId && r.instruction === definition.instruction && JSON.stringify(r.when) === JSON.stringify(definition.when));
    if (duplicate) return { rule: structuredClone(duplicate), duplicate: true };
    if (this.state.rules.length >= 250) return fail('Maximum 250 automations.');
    const rule: AutomationRule = { ...definition, id: randomUUID(), revision: 1, createdAt: this.now(), updatedAt: this.now() };
    const match = this.match(rule);
    this.state.rules.push(rule); this.state.matches[rule.id] = { match: match === 'uncertain' ? null : match }; this.save();
    return { rule: structuredClone(rule) };
  }
  update(ruleId: string, input: unknown) {
    const row = object(input), rule = this.state.rules.find(r => r.id === ruleId);
    if (!rule) throw new AutomationError('Automation not found.', 404);
    if (row.revision != null && row.revision !== rule.revision) throw new AutomationError('Automation changed. Read it again before updating.', 409);
    const patch: Partial<AutomationRule> = {};
    if (row.name != null) patch.name = str(row.name, 'automation name');
    if (row.instruction != null) patch.instruction = str(row.instruction, 'Hermes instruction', 12000);
    if (row.when != null) patch.when = validateCondition(row.when);
    if (row.enabled != null) patch.enabled = bool(row.enabled, 'enabled');
    if (row.cooldownSeconds != null) patch.cooldownSeconds = num(row.cooldownSeconds, 'cooldown seconds', 10, 86400);
    if (!Object.keys(patch).length) return fail('No editable rule fields supplied.');
    Object.assign(rule, patch, { revision: rule.revision + 1, updatedAt: this.now() });
    const match = this.match(rule);
    this.state.matches[rule.id] = { ...this.state.matches[rule.id], match: match === 'uncertain' ? null : match }; this.save();
    return { rule: structuredClone(rule) };
  }
  remove(ruleId: string) {
    if (!this.state.rules.some(r => r.id === ruleId)) throw new AutomationError('Automation not found.', 404);
    this.state.rules = this.state.rules.filter(r => r.id !== ruleId); delete this.state.matches[ruleId]; this.save(); return { deleted: ruleId };
  }
  ingest(input: unknown) {
    const body = object(input), deviceId = id(body.deviceId), device = this.device(deviceId);
    if (!device?.enabled) throw new AutomationError('Phone automations are disabled or unregistered.', 409);
    if (!Array.isArray(body.events) || body.events.length > 100) return fail('Supply at most 100 phone events.');
    // Validate the entire batch before any event can enqueue an action.
    const events = body.events.map((value: unknown) => {
      const row = object(value), common = { id: id(row.id), at: num(row.at, 'event timestamp', 0, Number.MAX_SAFE_INTEGER), snapshot: row.snapshot === true };
      if (row.type === 'bluetooth') return { ...common, type: 'bluetooth' as const, address: address(row.address), connected: bool(row.connected, 'connected') };
      if (row.type === 'location') return { ...common, type: 'location' as const, latitude: num(row.latitude, 'latitude', -90,90), longitude: num(row.longitude, 'longitude', -180,180), accuracy: num(row.accuracy, 'accuracy',0,100000) };
      return fail('Unknown phone event type.');
    }).sort((a, b) => a.at - b.at);
    let accepted = 0, ignored = 0;
    const observations = this.state.observations[deviceId] ??= { bluetooth: {} };
    // Advance clock conditions against the old sensor state first. A baseline
    // snapshot must not hide an unrelated scheduled edge in the same minute.
    this.evaluate(deviceId);
    for (const event of events) {
      const key = deviceId + ':' + event.id;
      if (this.state.eventIds.includes(key) || this.now() - event.at > 5*60_000 || event.at - this.now() > 30_000 || !device.capabilities[event.type]) { ignored++; continue; }
      this.state.eventIds.push(key); this.state.eventIds = this.state.eventIds.slice(-4000);
      if (event.type === 'bluetooth') {
        const previous = observations.bluetooth[event.address];
        if (previous && event.at <= previous.at) { ignored++; continue; }
        device.receivedAt = this.now();
        // An actual ACL transition provides its preceding state, unlike an initial snapshot.
        if (!event.snapshot) {
          if (!previous) observations.bluetooth[event.address] = { at: event.at - 1, value: !event.connected };
          for (const rule of this.state.rules.filter(r => r.deviceId === deviceId)) {
            const match = this.match(rule);
            this.state.matches[rule.id] = { ...this.state.matches[rule.id], match: match === 'uncertain' ? null : match };
          }
        }
        observations.bluetooth[event.address] = { at: event.at, value: event.connected };
      } else {
        if (observations.location && event.at <= observations.location.at) { ignored++; continue; }
        observations.location = { at: event.at, latitude: event.latitude, longitude: event.longitude, accuracy: event.accuracy };
      }
      device.receivedAt = this.now(); accepted++;
      this.evaluate(deviceId, event.snapshot);
    }
    this.save(); this.drain(); return { accepted, ignored, needs: this.needs(deviceId) };
  }
  private evaluate(deviceId?: string, baseline = false) {
    for (const rule of this.state.rules) {
      if (deviceId && rule.deviceId !== deviceId) continue;
      const prior = this.state.matches[rule.id] ?? { match: null };
      const evaluated = this.match(rule);
      const current = evaluated === 'uncertain' ? prior.match : evaluated;
      const slots = exactTimeSlots(rule.when, this.now());
      if (rule.enabled && this.device(rule.deviceId)?.enabled && !baseline && prior.match === false && current === true &&
          this.now() - (prior.lastRunAt ?? -Infinity) >= rule.cooldownSeconds*1000 &&
          !slots.some(slot => prior.timeSlots?.includes(slot)) &&
          !this.state.runs.some(run => run.ruleId === rule.id && ['queued', 'running'].includes(run.status))) {
        this.state.runs.push({ id: randomUUID(), ruleId: rule.id, ruleName: rule.name, instruction: rule.instruction, deviceId: rule.deviceId, at: this.now(), status: 'queued' });
        prior.lastRunAt = this.now();
        prior.timeSlots = [...(prior.timeSlots ?? []), ...slots].slice(-50);
      }
      this.state.matches[rule.id] = { ...prior, match: current };
    }
    // Keep active records and a bounded execution history.
    const finished = this.state.runs.filter(r => !['queued','running'].includes(r.status)).slice(-250);
    this.state.runs = finished.concat(this.state.runs.filter(r => ['queued','running'].includes(r.status)));
  }
  tick() { this.evaluate(); this.save(); this.drain(); }
  private drain() {
    while (this.active < 2) {
      const run = this.state.runs.find(r => r.status === 'queued'); if (!run) return;
      const rule = this.state.rules.find(r => r.id === run.ruleId);
      if (!rule?.enabled || !this.device(run.deviceId)?.enabled || this.now() - run.at > 5*60_000) { run.status = 'skipped'; run.finishedAt = this.now(); this.save(); continue; }
      run.status = 'running'; this.save(); this.active++;
      void Promise.resolve().then(() => this.execute(structuredClone(rule), structuredClone(run), threadId => { run.threadId = threadId; this.save(); }))
        .then(result => { run.status = result.status; run.error = result.error?.slice(0, 1000); })
        .catch(() => { run.status = 'unknown'; run.error = 'Execution could not be confirmed. This action will not be retried automatically.'; })
        .finally(() => { run.finishedAt = this.now(); this.active--; this.save(); this.drain(); });
    }
  }
}
