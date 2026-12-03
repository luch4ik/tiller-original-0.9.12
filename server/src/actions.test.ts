import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  ActionAudit, ActionKeyStore, ActionService, ActionSettingsStore, buildCatalog, envHomeLocation, houseParts, irKeySlug, keyPrincipal, nameSlug,
  nearHomeRefusal, sessionPrincipal, type ActionExecutors, type DeviceRow, type Inventory, type Principal, type TrackedFix,
} from './actions.js';

const dir = mkdtempSync(path.join(tmpdir(), 'tiller-actions-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => path.join(dir, `${name}-${++n}`);
const PEPPER = 'test-pepper-not-a-production-secret';

/** The live v2 inventory on 2026-11-28 evening, after the re-pair (docs/ops/DEVICES-API.md, devices lane). */
const sw = (id: string, name: string, gangs: [string, string][], category = 'kg'): DeviceRow => ({ id, name, category, kind: 'switch', online: true,
  availability: 'online', reason: null, reasonText: null, controllable: true, gangs: gangs.map(([code, gangName]) => ({ code, name: gangName })),
  controls: gangs.map(([code]) => ({ code, type: 'bool' })), status: Object.fromEntries(gangs.map(([code]) => [code, false])) });
const LIVE_ROWS: DeviceRow[] = [
  { id: '000000000000000000000e', name: 'Zigbee gateway', category: 'wg2', kind: 'gateway', online: true, controllable: false, gangs: [], controls: [], status: {} },
  sw('0000000000000000000019', 'bedroom light', [['switch_1', 'bedroom light']]),
  sw('0000000000000000000011', 'above bed', [['switch_1', 'above bed']]),
  sw('000000000000000000000f', 'Main light', [['switch_1', 'Kitchen'], ['switch_2', 'Living room']]),
  { id: '0000000000000000000015', name: 'Kitchen curtain', category: 'kg', kind: 'curtain', online: true, controllable: true, gangs: [],
    controls: [{ code: 'control', type: 'enum' }], status: { switch_1: false, switch_2: false } },
  sw('000000000000000000000c', 'bathroom & laundry', [['switch_1', 'Laundry'], ['switch_2', 'Bathroom']]),
  sw('0000000000000000000017', 'Garden', [['switch_1', 'Garden']], 'tdq'),
  { id: '0000000000000000000010', name: 'Curtain 2', tuyaName: '1 CURTAIN SWITCH WIFI', category: 'clkg', kind: 'curtain', online: true, controllable: true, gangs: [],
    controls: [{ code: 'control', type: 'enum' }, { code: 'percent_control', type: 'percent' }], status: { control: 'stop' } },
  sw('0000000000000000000013', 'Outside', [['switch_1', 'Outside']]),
  { id: '000000000000000000000b', name: 'Audio', category: 'infrared_amplifier', kind: 'ir_remote', online: true, controllable: true, gangs: [], controls: [] },
];
/** The same house while the gateway rejected Tiller's keys (the state before the re-key). */
const DARK_ROWS: DeviceRow[] = LIVE_ROWS.map(row => row.kind === 'switch' || row.kind === 'curtain' ? { ...row, online: false, controllable: false, status: {},
  availability: 'unknown', reason: 'key_rejected', reasonText: 'Re-pair detected — Tiller needs the new Smart Life keys (re-key).' } : row);
const SNAPSHOT_ROWS = DARK_ROWS;
const online = LIVE_ROWS;
const IR = { ok: true as const, remotes: [
  { id: '000000000000000000000b', name: 'Audio', kind: 'audio', available: true, keys: ['mute', 'vol+', 'vol-'] },
  { id: '000000000000000000001a', name: 'TV Samsung', kind: 'tv', available: false, keys: [] },
] };
const TV = { ok: true as const, available: true, power: 'on', commands: ['volume', 'mute', 'power_off', 'power_on', 'up'] };
const AC = { ok: true as const, power: 'on', mode: 'heat' };
const FULL = { tuya: true, bridge: true, gates: true, goodbye: true };
const inventory = (rows = online): Inventory => ({ devices: { ok: true, rows }, tv: TV, ir: IR, ac: AC });

test('the actions module can never reach PalGate by itself', () => {
  for (const file of ['actions.ts', 'actionRoutes.ts']) {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /openPalgate|gateInvocation|createGateOpener|palgate open/, `${file} must only receive a gate executor by injection`);
    // Only the pure table and routing helpers may come from palgate.ts.
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/palgate\.js'/g)) {
      const names = match[1].split(',').map(name => name.trim().replace(/^type\s+/, '')).filter(Boolean);
      for (const name of names) assert.ok(['GATES', 'isGateId', 'resolveGate', 'GateId', 'GateRequest'].includes(name), `${file} imports ${name} from palgate.ts`);
    }
  }
});

test('catalog lists gates, composites, gangs, curtains, AC, TV, audio and routines with stable unique ids', () => {
  const defs = buildCatalog(inventory(), FULL);
  const ids = defs.map(def => def.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  for (const id of ids) assert.match(id, /^[a-z0-9][a-z0-9._-]{1,63}$/);
  for (const id of ['gate.btzet', 'gate.shlomi', 'gate.trio', 'gate.auto', 'lights.all.off', 'lights.outside.on', 'lights.outside.off',
    'light.kitchen.on', 'light.living-room.off', 'light.laundry.on', 'light.bathroom.off', 'light.above-bed.on', 'light.bedroom.off', 'light.garden.on',
    'light.outside.off', 'curtain.kitchen.open', 'curtain.curtain-2.stop', 'curtains.all.open', 'curtains.all.close', 'ac.off', 'ac.on', 'ac.cool', 'ac.heat',
    'tv.off', 'tv.on', 'tv.mute', 'tv.unmute', 'audio.mute', 'audio.volume-up', 'audio.volume-down', 'routine.goodbye', 'routine.goodbye-lights']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.some(id => id.includes('gateway') || id.includes('000000000000000000000e')), 'the gateway and IR rows are not switches');
  assert.equal(defs.find(def => def.id === 'light.living-room.on')!.label, 'Living room light on');
  assert.equal(defs.find(def => def.id === 'light.bedroom.on')!.label, 'Bedroom light on');
  assert.equal(defs.find(def => def.id === 'curtain.curtain-2.open')!.label, 'Curtain 2 open');
  // Physical gate actuation always needs an explicit confirm and is gate-class sensitive.
  for (const def of defs.filter(row => row.kind === 'gate')) { assert.equal(def.needsConfirm, true); assert.equal(def.sensitive, true); }
  for (const def of defs.filter(row => row.kind !== 'gate')) assert.equal(def.sensitive, false);
});

test('composites follow the live inventory: every light gang off; outside = the outdoor-named gangs', () => {
  const defs = buildCatalog(inventory(), FULL);
  const stepsOf = (id: string) => (defs.find(def => def.id === id)!.plan as { steps: { deviceId: string; code: string; value: unknown }[] }).steps;
  assert.deepEqual(stepsOf('lights.all.off').map(step => `${step.deviceId}:${step.code}`).sort(), [
    '000000000000000000000c:switch_1', '000000000000000000000c:switch_2', '000000000000000000000f:switch_1', '000000000000000000000f:switch_2',
    '0000000000000000000011:switch_1', '0000000000000000000013:switch_1', '0000000000000000000017:switch_1', '0000000000000000000019:switch_1',
  ]);
  assert.ok(stepsOf('lights.all.off').every(step => step.value === false));
  assert.deepEqual(stepsOf('lights.outside.on').map(step => [step.deviceId, step.value]).sort(), [['0000000000000000000013', true], ['0000000000000000000017', true]]);
  assert.deepEqual(stepsOf('curtains.all.close').map(step => [step.deviceId, step.code, step.value]),
    [['0000000000000000000015', 'control', 'close'], ['0000000000000000000010', 'control', 'close']]);
  // An appliance on a switch module is a switch, never a light.
  const withHeater = buildCatalog(inventory([...LIVE_ROWS, sw('bf0000000000000000heatr', 'Water heater', [['switch_1', 'Water heater']])]), FULL);
  assert.ok(withHeater.some(def => def.id === 'switch.water-heater.on' && def.kind === 'switch' && def.group === 'Switches'));
  assert.ok(!(withHeater.find(def => def.id === 'lights.all.off')!.plan as { steps: { deviceId: string }[] }).steps.some(step => step.deviceId === 'bf0000000000000000heatr'));
});

test('availability comes from the v2 row: controllable, reasonText, and honest when unknown or unconfigured', () => {
  const dark = buildCatalog(inventory(DARK_ROWS), FULL);
  const kitchen = dark.find(def => def.id === 'light.kitchen.off')!;
  assert.equal(kitchen.available, false);
  assert.match(kitchen.reason!, /re-key/);
  assert.equal(dark.find(def => def.id === 'lights.all.off')!.available, false);
  const partial = buildCatalog(inventory(LIVE_ROWS.map(row => row.id === '0000000000000000000013' ? { ...row, online: false, controllable: false, reasonText: 'The gateway can’t reach this device.' } : row)), FULL);
  const all = partial.find(def => def.id === 'lights.all.off')!;
  assert.equal(all.available, true);
  assert.match(all.reason!, /1 of 6 devices unavailable: The gateway can’t reach this device/);
  const gone = buildCatalog({ ...inventory(), devices: { ok: false, error: 'bridge down' } }, FULL);
  assert.equal(gone.find(def => def.id === 'lights.all.off')!.available, false, 'fixed ids stay listed');
  assert.match(gone.find(def => def.id === 'lights.all.off')!.reason!, /Home inventory unavailable \(bridge down\)/);
  assert.equal(gone.some(def => def.id === 'light.kitchen.on'), false, 'no live data, no per-gang actions');
  const bare = buildCatalog({ devices: { ok: false, error: 'x' }, tv: { ok: false, error: 'x' }, ir: { ok: false, error: 'x' }, ac: { ok: false, error: 'x' } },
    { tuya: false, bridge: false, gates: false, goodbye: false });
  for (const id of ['lights.all.off', 'ac.off', 'tv.off', 'gate.btzet', 'routine.goodbye']) assert.equal(bare.find(row => row.id === id)!.available, false, id);
  assert.equal(bare.some(def => def.kind === 'audio'), false, 'IR keys are actions only while the IR inventory lists them');
  const tvGone = buildCatalog({ ...inventory(), tv: { ...TV, commands: ['volume'] } }, FULL).find(def => def.id === 'tv.off')!;
  assert.equal(tvGone.available, false);
});

test('slugs: readable, stable under the helm re-ranking rows, unique, and id-based when a name has no ASCII', () => {
  assert.equal(nameSlug('Living room', /^lights?$/), 'living-room');
  assert.equal(nameSlug('bedroom light', /^lights?$/), 'bedroom');
  assert.equal(nameSlug('Curtain 2', /^curtains?$/), 'curtain-2');
  assert.equal(nameSlug('Kitchen curtain', /^curtains?$/), 'kitchen');
  assert.equal(nameSlug('Café Lights', /^lights?$/), 'cafe');
  assert.equal(nameSlug('אור במטבח'), null);
  const twins = [sw('bf0000000000000000aaaaa', 'Porch', [['switch_1', 'Porch']]), sw('bf0000000000000000bbbbb', 'Porch', [['switch_1', 'Porch']])];
  const forward = houseParts(twins).gangs.map(gang => [gang.deviceId, gang.slug]);
  const reverse = houseParts([...twins].reverse()).gangs.map(gang => [gang.deviceId, gang.slug]);
  assert.deepEqual(Object.fromEntries(forward), Object.fromEntries(reverse), 'ranking order never changes an id');
  assert.deepEqual(Object.fromEntries(forward), { bf0000000000000000aaaaa: 'porch', bf0000000000000000bbbbb: 'porch-2' });
  const hebrew = houseParts([sw('bf0000000000000000hebrw', 'מטבח', [['switch_1', 'מטבח']])]).gangs[0];
  assert.equal(hebrew.slug, 'bf0000000000000000hebrw-1');
  // A v1 row (no kind/gangs) still yields gangs from its live status.
  const v1 = houseParts([{ id: 'bf0000000000000000v1row', name: 'Hall', category: 'kg', online: true, status: { switch_1: true, switch_2: false, switch_backlight: true } }]);
  assert.deepEqual(v1.gangs.map(gang => [gang.code, gang.slug]), [['switch_1', 'hall-1'], ['switch_2', 'hall-2']]);
});

// A source-tree check: release directories (deploy-shared) ship no mobile sources, so it skips there.
const ANDROID_ACTIONS = new URL('../../mobile/composeApp/src/commonMain/kotlin/online/luchik/helm/Actions.kt', import.meta.url);
test('every fixed Android action shortcut (Samsung Routines) names an action the helm offers', { skip: !existsSync(ANDROID_ACTIONS) && 'no mobile sources in this tree' }, () => {
  const kotlin = readFileSync(ANDROID_ACTIONS, 'utf8');
  const block = kotlin.slice(kotlin.indexOf('val ROUTINE_SHORTCUTS'), kotlin.indexOf(')', kotlin.indexOf('listOf(', kotlin.indexOf('val ROUTINE_SHORTCUTS'))) + 1);
  const ids = [...block.matchAll(/"([a-z0-9._-]+)" to "/g)].map(match => match[1]);
  assert.equal(ids.length, 9);
  const catalog = new Set(buildCatalog(inventory(SNAPSHOT_ROWS), FULL).map(def => def.id));
  for (const id of ids) assert.ok(catalog.has(id), `shortcut ${id} is not in the catalog`);
});

test('IR key slugs are readable and stable', () => {
  assert.equal(irKeySlug('vol+'), 'volume-up');
  assert.equal(irKeySlug('vol-'), 'volume-down');
  assert.equal(irKeySlug('VOLUME_UP'), 'volume-up');
  assert.equal(irKeySlug('mute'), 'mute');
  assert.equal(irKeySlug('Power On'), 'power-on');
});

test('action keys: shown once, stored as an HMAC, scoped, revocable, never a session', () => {
  const file = fresh('keys.json');
  const store = new ActionKeyStore(file, PEPPER, () => 1_000);
  const { key, token } = store.mint({ label: 'Tasker on S23+' });
  assert.match(token, /^tak1\.[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(key.gates, []);
  assert.equal(key.nearHome, 'off');
  assert.ok(!readFileSync(file, 'utf8').includes(token.split('.')[2]), 'the secret is never written');
  assert.equal(store.verify(token)?.id, key.id);
  assert.equal(store.verify(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(store.verify(`ts1.${Date.now() + 1e6}.nonce.signature`), null, 'a session token is not a key');
  assert.equal(new ActionKeyStore(file, 'another-pepper-entirely-xx').verify(token), null, 'rotating the signing secret revokes keys');
  assert.equal(new ActionKeyStore(file, PEPPER).verify(token)?.label, 'Tasker on S23+', 'keys survive a restart');
  const gated = store.mint({ label: 'Gate key', gates: ['btzet', 'auto'] });
  assert.deepEqual(gated.key.gates, ['btzet', 'auto']);
  assert.equal(gated.key.nearHome, 'tracked', 'a key that may open gates defaults to the tracked-location rule');
  assert.equal(store.mint({ label: 'All', gates: 'all' }).key.gates.length, 4);
  assert.throws(() => store.mint({ label: 'x', gates: ['road'] }), /gates must be/);
  assert.throws(() => store.mint({ label: 'x', kinds: ['gate'] }), /non-gate/);
  assert.throws(() => store.mint({ label: '' }), /label/);
  assert.throws(() => store.mint({ label: 'x', gateBudgetPerHour: 0 }), /gateBudgetPerHour/);
  assert.equal(store.update(key.id, { gates: ['shlomi'], nearHome: 'reported' }).gates[0], 'shlomi');
  store.revoke(key.id);
  assert.equal(store.verify(token), null);
  assert.ok(store.list().some(row => row.id === key.id && row.revokedAt), 'revoked rows stay listed for the audit trail');
  assert.ok(!JSON.stringify(store.list()).includes('hash'));
  assert.throws(() => new ActionKeyStore(fresh('k'), 'short').mint({ label: 'x' }), /signing secret/);
});

test('near-home: off, no home, reported versus tracked, stale and imprecise fixes', () => {
  const home = { latitude: 32.794, longitude: 34.989, radiusMeters: 300 };
  const now = 10_000_000;
  const near = { latitude: 32.7945, longitude: 34.9893, accuracy: 20, at: now - 60_000 };
  const far = { latitude: 32.08, longitude: 34.78, accuracy: 20, at: now - 60_000 };
  assert.equal(nearHomeRefusal('off', null, null, null, now), null);
  assert.match(nearHomeRefusal('reported', null, near, null, now)!, /no home location/);
  assert.equal(nearHomeRefusal('reported', home, near, null, now), null);
  assert.match(nearHomeRefusal('tracked', home, near, null, now)!, /No recent phone location/, 'a client claim never satisfies tracked');
  assert.equal(nearHomeRefusal('tracked', home, null, { ...near, deviceId: 'p' }, now), null);
  assert.match(nearHomeRefusal('tracked', home, null, { ...far, deviceId: 'p' }, now)!, /km|m from home/);
  assert.match(nearHomeRefusal('reported', home, { ...near, at: now - 11 * 60_000 }, null, now)!, /too old/);
  assert.match(nearHomeRefusal('reported', home, { ...near, accuracy: 900 }, null, now)!, /imprecise/);
  // The owner's session vouches for the location it sends, whatever the mode.
  assert.equal(nearHomeRefusal('tracked', home, near, null, now, true), null);
  assert.match(nearHomeRefusal('tracked', home, far, null, now, true)!, /from home/);
});

test('settings persist the home point; TILLER_HOME_LOCATION seeds it', () => {
  assert.deepEqual(envHomeLocation({ TILLER_HOME_LOCATION: '32.79, 34.98, 250' }), { latitude: 32.79, longitude: 34.98, radiusMeters: 250 });
  assert.equal(envHomeLocation({ TILLER_HOME_LOCATION: 'nowhere' }), null);
  const file = fresh('settings.json');
  const store = new ActionSettingsStore(file, { latitude: 1, longitude: 2, radiusMeters: 300 });
  assert.equal(store.get().home?.latitude, 1);
  store.update({ home: { latitude: 32.79, longitude: 34.98, radiusMeters: 400 }, unattendedSessionGatesNearHome: 'tracked' });
  const reloaded = new ActionSettingsStore(file).get();
  assert.equal(reloaded.home?.radiusMeters, 400);
  assert.equal(reloaded.unattendedSessionGatesNearHome, 'tracked');
  assert.throws(() => store.update({ home: { latitude: 100, longitude: 0 } }), /latitude/);
});

test('audit appends JSON lines, rotates and reads newest first', () => {
  const file = fresh('audit.jsonl');
  const audit = new ActionAudit(file, 400);
  for (let i = 0; i < 6; i++) audit.record({ at: i, requestId: `r${i}`, actionId: 'tv.off', kind: 'tv', principal: 'session', label: 'Owner session', source: 'app', outcome: 'ok', http: 200, detail: null, ms: 1 });
  const recent = audit.recent(2);
  assert.equal(recent[0].requestId, 'r5');
  assert.ok(readFileSync(`${file}.1`, 'utf8').length > 0, 'rotated');
});

// ------------------------------------------------------------------ service with fakes

type Call = { kind: string; args: unknown[] };
function harness(over: Partial<ActionExecutors> = {}, opts: { tracked?: TrackedFix | null; now?: () => number } = {}) {
  const calls: Call[] = [];
  const notices: { title: string; body: string }[] = [];
  let tuyaReply: (deviceId: string, code: string, value: unknown) => Promise<{ status: number; body: unknown }> =
    async (deviceId, code, value) => ({ status: 200, body: { device_id: deviceId, code, value, ok: true, via: 'lan' } });
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ kind: `fetch ${init?.method ?? 'GET'} ${target.replace('http://bridge.test', '')}`, args: [body] });
    const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (target.endsWith('/tv') && init?.method === 'POST') return reply({ ok: true, command: body.command, request_id: body.request_id, status: 'command-accepted' });
    if (target.endsWith('/tv')) return reply({ id: 'samsung-tv', available: true, power: 'on', commands: [{ id: 'power_off' }, { id: 'power_on' }, { id: 'mute' }] });
    if (target.endsWith('/ir') && init?.method === 'POST') return reply({ ok: true, device_id: body.device_id, key: body.key, status: 'command-accepted' });
    if (target.endsWith('/ir')) return reply({ remotes: IR.remotes, observedAt: Date.now() });
    if (target.endsWith('/ac') && init?.method === 'POST') return reply({ ok: true, state: { power: body.action === 'off' ? 'off' : 'on', mode: body.mode ?? 'heat', temp: 27, fan: 'high' } });
    if (target.endsWith('/ac')) return reply({ power: 'on', mode: 'heat', temp: 27, fan: 'high' });
    return reply({ error: 'nope' }, 404);
  }) as typeof fetch;
  const executors: ActionExecutors = {
    tuya: async (deviceId, code, value) => { calls.push({ kind: 'tuya', args: [deviceId, code, value] }); return tuyaReply(deviceId, code, value); },
    gate: async (gate, via) => { calls.push({ kind: 'gate', args: [gate, via] }); return { status: 'command-accepted', gate }; },
    bridgeUrl: 'http://bridge.test',
    goodbyeCommand: 'ssh host home-goodbye',
    devices: async () => ({ devices: online }),
    fetcher,
    execFile: async (bin, args) => { calls.push({ kind: 'exec', args: [bin, ...args] }); return { code: 0, stdout: 'done: 8/8 succeeded.' }; },
    notify: payload => { notices.push(payload); },
    trackedLocation: () => opts.tracked ?? null,
    ...over,
  };
  const keys = new ActionKeyStore(fresh('keys.json'), PEPPER);
  const settings = new ActionSettingsStore(fresh('settings.json'), { latitude: 32.794, longitude: 34.989, radiusMeters: 300 });
  const audit = new ActionAudit(fresh('audit.jsonl'));
  const service = new ActionService(executors, keys, settings, audit, opts.now);
  return { service, calls, notices, audit, keys, settings, setTuya: (fn: typeof tuyaReply) => { tuyaReply = fn; } };
}
const owner = (source = 'app'): Principal => sessionPrincipal(source, { home: null, unattendedSessionGatesNearHome: 'off' });

test('a light action drives exactly one gang through the injected tuya path and is audited', async () => {
  const h = harness();
  const outcome = await h.service.run(owner(), 'light.kitchen.off', { requestId: 'req-light-0001' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.http, 200);
  assert.equal(outcome.status, 'command-accepted');
  assert.equal(outcome.physicalVerified, false);
  assert.deepEqual(h.calls.filter(call => call.kind === 'tuya').map(call => call.args), [['000000000000000000000f', 'switch_1', false]]);
  const [entry] = h.audit.recent(1);
  assert.equal(entry.actionId, 'light.kitchen.off');
  assert.equal(entry.outcome, 'ok');
  assert.equal(entry.requestId, 'req-light-0001');
});

test('idempotency: a repeated requestId replays the first result; reuse for another action is refused', async () => {
  const h = harness();
  const first = await h.service.run(owner(), 'curtain.kitchen.open', { requestId: 'same-request-1' });
  const again = await h.service.run(owner(), 'curtain.kitchen.open', { requestId: 'same-request-1' });
  assert.equal(first.ok, true);
  assert.equal(again.replayed, true);
  assert.equal(h.calls.filter(call => call.kind === 'tuya').length, 1);
  const clash = await h.service.run(owner(), 'curtain.kitchen.close', { requestId: 'same-request-1' });
  assert.equal(clash.http, 409);
  // A different principal has its own request-id space.
  const { key } = h.keys.mint({ label: 'other' });
  const other = await h.service.run(keyPrincipal(key, 'http'), 'curtain.kitchen.open', { requestId: 'same-request-1' });
  assert.equal(other.replayed, undefined);
});

test('identical actions in flight share one physical write', async () => {
  const h = harness();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.setTuya(async (deviceId, code, value) => { await gate; return { status: 200, body: { device_id: deviceId, code, value, ok: true } }; });
  const a = h.service.run(owner(), 'tv.mute');
  void a;
  const one = h.service.run(owner(), 'light.bedroom.on', { requestId: 'concurrent-aa' });
  const two = h.service.run(owner(), 'light.bedroom.on', { requestId: 'concurrent-bb' });
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  const [x, y] = await Promise.all([one, two]);
  assert.equal(x.ok && y.ok, true);
  assert.equal(h.calls.filter(call => call.kind === 'tuya').length, 1);
});

test('gates: explicit confirm, per-key grant, auto routing, cooldown passthrough and a notification for keys', async () => {
  const h = harness({}, { now: () => Date.UTC(2026, 10, 28, 8, 0) }); // 10:00 in Jerusalem (UTC+2 in November)
  const refused = await h.service.run(owner(), 'gate.btzet');
  assert.equal(refused.http, 400);
  assert.match(refused.detail!, /confirm/);
  assert.equal(h.calls.filter(call => call.kind === 'gate').length, 0);
  const auto = await h.service.run(owner(), 'gate.auto', { confirm: true });
  assert.equal(auto.ok, true);
  assert.equal((h.calls.find(call => call.kind === 'gate')!.args[0]), 'trio', '10:00 routes auto to the third gate');
  assert.match(String(h.calls.find(call => call.kind === 'gate')!.args[1]), /action gate\.auto by session via app/);
  assert.equal(h.notices.length, 0, 'the owner tapping in the app is not notified');
  const { key: plain } = h.keys.mint({ label: 'no gates' });
  const denied = await h.service.run(keyPrincipal(plain, 'tasker'), 'gate.main', { confirm: true });
  assert.equal(denied.http, 403);
  assert.equal(denied.actionId, 'gate.btzet', 'aliases resolve to the canonical id');
  assert.equal(h.notices.length, 1, 'a key refused at a gate tells the owner (a leaked key probing)');
  assert.match(h.notices[0].title, /Main gate: refused for Key “no gates”/);
  const { key: gated } = h.keys.mint({ label: 'Tasker', gates: ['btzet'], nearHome: 'off', gateBudgetPerHour: 2 });
  const opened = await h.service.run(keyPrincipal(gated, 'tasker'), 'gate.btzet', { confirm: true });
  assert.equal(opened.ok, true);
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1].title, /Main gate: open command sent/);
  assert.match(h.notices[1].body, /Tasker/);
  assert.equal((await h.service.run(keyPrincipal(gated, 'tasker'), 'gate.shlomi', { confirm: true })).http, 403, 'only the granted gate');
});

test('gate cooldown from the shared opener becomes a 429 with Retry-After, never a retry', async () => {
  let calls = 0;
  const h = harness({ gate: async () => { calls++; throw new Error('Gate command just sent. Wait before trying again.'); } });
  const outcome = await h.service.run(owner(), 'gate.shlomi', { confirm: true });
  assert.equal(outcome.http, 429);
  assert.equal(outcome.retryAfterS, 15);
  assert.equal(calls, 1);
  const failing = harness({ gate: async () => { throw new Error('PalGate did not confirm the command. Physical state is unknown; no automatic retry.'); } });
  const failed = await failing.service.run(owner(), 'gate.trio', { confirm: true });
  assert.equal(failed.http, 502);
  assert.match(failed.detail!, /Physical state is unknown/);
});

test('gate budget and near-home rules for keys', async () => {
  const tracked: TrackedFix = { deviceId: 'phone', latitude: 32.7945, longitude: 34.9893, accuracy: 15, at: Date.now() - 30_000 };
  const h = harness({}, { tracked });
  const { key } = h.keys.mint({ label: 'Arrive', gates: ['btzet', 'shlomi'], gateBudgetPerHour: 1 });
  assert.equal(key.nearHome, 'tracked');
  const first = await h.service.run(keyPrincipal(key, 'http'), 'gate.btzet', { confirm: true });
  assert.equal(first.ok, true);
  const second = await h.service.run(keyPrincipal(key, 'http'), 'gate.shlomi', { confirm: true });
  assert.equal(second.http, 429);
  assert.ok(second.retryAfterS! > 60);
  const away = harness({}, { tracked: { ...tracked, latitude: 32.08, longitude: 34.78 } });
  const { key: k2 } = away.keys.mint({ label: 'Arrive', gates: ['btzet'] });
  const far = await away.service.run(keyPrincipal(k2, 'http'), 'gate.btzet', { confirm: true });
  assert.equal(far.http, 403);
  assert.match(far.detail!, /from home/);
  assert.equal(away.calls.filter(call => call.kind === 'gate').length, 0);
  // Unattended session sources follow the owner's setting.
  away.settings.update({ unattendedSessionGatesNearHome: 'tracked' });
  const routine = await away.service.run(sessionPrincipal('routine', away.settings.get()), 'gate.btzet', { confirm: true });
  assert.equal(routine.http, 403);
  const tapped = await away.service.run(sessionPrincipal('app', away.settings.get()), 'gate.btzet', { confirm: true });
  assert.equal(tapped.ok, true, 'a tap inside the app is never geofenced');
  const arriving = await away.service.run(sessionPrincipal('routine', away.settings.get()), 'gate.btzet',
    { confirm: true, location: { latitude: 32.7942, longitude: 34.9891, accuracy: 25, at: Date.now() - 5_000 } });
  assert.equal(arriving.ok, true, 'a routine run carrying a fresh fix near home passes, even in tracked mode');
});

test('kind scopes, unconfigured helms and the per-principal rate limit', async () => {
  const h = harness();
  const { key } = h.keys.mint({ label: 'lights only', kinds: ['lights'] });
  assert.equal((await h.service.run(keyPrincipal(key, 'http'), 'light.kitchen.on')).http, 403);
  assert.equal((await h.service.run(keyPrincipal(key, 'http'), 'lights.outside.on')).ok, true);
  const bare = harness({ tuya: null, bridgeUrl: '', goodbyeCommand: '', gate: null, devices: null });
  assert.equal((await bare.service.run(owner(), 'light.kitchen.on')).http, 404, 'no inventory, no per-gang ids');
  assert.equal((await bare.service.run(owner(), 'lights.all.off')).http, 503);
  assert.equal((await bare.service.run(owner(), 'tv.off')).http, 503);
  assert.equal((await bare.service.run(owner(), 'gate.btzet', { confirm: true })).http, 503);
  assert.equal((await bare.service.run(owner(), 'no.such.action')).http, 404);
  const limited = harness();
  const { key: busy } = limited.keys.mint({ label: 'busy' });
  let last;
  for (let i = 0; i < 21; i++) last = await limited.service.run(keyPrincipal(busy, 'http'), 'tv.mute');
  assert.equal(last!.http, 429);
  assert.ok(last!.retryAfterS! >= 1);
});

test('a composite reports partial failure per step and as a 502', async () => {
  const h = harness();
  h.setTuya(async (deviceId, code, value) => deviceId === '0000000000000000000013'
    ? { status: 502, body: { error: 'no LAN route for that device or code' } }
    : { status: 200, body: { device_id: deviceId, code, value, ok: true, lane: 'lan' } });
  const outcome = await h.service.run(owner('routine'), 'lights.all.off');
  assert.equal(outcome.status, 'partial');
  assert.equal(outcome.http, 502);
  assert.equal(outcome.steps.length, 8);
  assert.equal(outcome.steps.filter(step => !step.ok).length, 1);
  assert.match(outcome.detail!, /Outside light: no LAN route/);
  h.setTuya(async () => { throw new Error('bridge timeout'); });
  const failed = await h.service.run(owner(), 'curtains.all.close');
  assert.equal(failed.status, 'failed');
});

test('AC, TV and IR go to the bridge with validated bodies and need its confirmation', async () => {
  const h = harness();
  assert.equal((await h.service.run(owner(), 'ac.cool')).ok, true);
  assert.deepEqual(h.calls.find(call => call.kind === 'fetch POST /ac')!.args[0], { action: 'on', mode: 'cool' });
  assert.equal((await h.service.run(owner(), 'tv.off')).ok, true);
  const tv = h.calls.find(call => call.kind === 'fetch POST /tv')!.args[0] as { command: string; request_id: string };
  assert.equal(tv.command, 'power_off');
  assert.match(tv.request_id, /^[A-Za-z0-9-]{16,80}$/);
  assert.equal((await h.service.run(owner(), 'tv.unmute')).ok, true);
  assert.deepEqual((h.calls.filter(call => call.kind === 'fetch POST /tv')[1].args[0] as { value: unknown }).value, false);
  await h.service.inventory(5_000);
  assert.equal((await h.service.run(owner(), 'audio.volume-up')).ok, true);
  const ir = h.calls.find(call => call.kind === 'fetch POST /ir')!.args[0] as { device_id: string; key: string };
  assert.deepEqual([ir.device_id, ir.key], ['000000000000000000000b', 'vol+']);
  // A bridge answer that does not echo the request is not a confirmation.
  const liar = harness({ fetcher: (async () => new Response(JSON.stringify({ ok: true, command: 'power_off', request_id: 'someone-else', status: 'command-accepted' }), { status: 200 })) as typeof fetch });
  const unconfirmed = await liar.service.run(owner(), 'tv.off');
  assert.equal(unconfirmed.ok, false);
  assert.match(unconfirmed.detail!, /not confirmed/);
});

test('goodbye runs the configured command, honours the occupancy guard and notifies on success', async () => {
  const h = harness();
  assert.equal((await h.service.run(owner(), 'routine.goodbye')).http, 400, 'full goodbye needs confirm');
  const lights = await h.service.run(owner(), 'routine.goodbye-lights');
  assert.equal(lights.ok, true);
  assert.deepEqual(h.calls.find(call => call.kind === 'exec')!.args, ['ssh', 'host', 'home-goodbye', '--lights-only']);
  assert.equal(h.notices.at(-1)!.title, '🏠 Goodbye mode ran');
  const guarded = harness({ execFile: async () => ({ code: 3, stdout: 'ABORTING goodbye — someone may still be home' }) });
  const aborted = await guarded.service.run(owner(), 'routine.goodbye', { confirm: true });
  assert.equal(aborted.http, 409);
  assert.match(aborted.detail!, /occupancy/);
});

test('a slow run answers 202 and the result is available to the same principal afterwards', async () => {
  const h = harness();
  let release!: () => void;
  h.setTuya(async (deviceId, code, value) => { await new Promise<void>(resolve => { release = resolve; }); return { status: 200, body: { device_id: deviceId, code, value, ok: true } }; });
  const early = await h.service.run(owner(), 'light.above-bed.on', { requestId: 'slow-run-0001', waitMs: 10 });
  assert.equal(early.http, 202);
  assert.equal(early.status, 'running');
  assert.equal(h.service.lookup(owner(), 'slow-run-0001'), 'running');
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  const settled = h.service.lookup(owner(), 'slow-run-0001');
  assert.ok(settled && settled !== 'running' && settled.ok);
  const { key } = h.keys.mint({ label: 'stranger' });
  assert.equal(h.service.lookup(keyPrincipal(key, 'http'), 'slow-run-0001'), null);
});

test('a composite with no members in the inventory is refused with the reason, not run as an empty plan', async () => {
  const indoor = LIVE_ROWS.filter(row => !['0000000000000000000013', '0000000000000000000017'].includes(row.id));
  let calls = 0;
  const service = new ActionService({ tuya: async () => { calls++; return { status: 200, body: { ok: true } }; }, gate: null, bridgeUrl: '', goodbyeCommand: '',
    devices: async () => ({ devices: indoor }) }, new ActionKeyStore(fresh('k.json'), PEPPER), new ActionSettingsStore(fresh('s.json')), new ActionAudit(fresh('a.jsonl')));
  const outcome = await service.run(owner('routine'), 'lights.outside.on');
  assert.equal(outcome.http, 503);
  assert.match(outcome.detail!, /No outside lights in the home inventory/);
  assert.equal(calls, 0);
});

test('a restart while the bridge is down keeps the last known device list (structure only), so ids keep resolving', async () => {
  const known = fresh('known.json');
  let fail = false;
  const executors: ActionExecutors = { tuya: async () => ({ status: 200, body: { ok: true } }), gate: null, bridgeUrl: '', goodbyeCommand: '',
    devices: async () => { if (fail) throw new Error('bridge down'); return { devices: LIVE_ROWS }; } };
  const stores = () => [new ActionKeyStore(fresh('k.json'), PEPPER), new ActionSettingsStore(fresh('s.json')), new ActionAudit(fresh('a.jsonl'))] as const;
  const first = new ActionService(executors, ...stores(), Date.now, known);
  assert.ok((await first.catalog(owner(), 5_000)).some(row => row.id === 'light.kitchen.on' && row.available));
  const stored = readFileSync(known, 'utf8');
  assert.ok(stored.includes('"Living room"') && !stored.includes('"switch_1":false') && !stored.includes('online'), 'shape only, never state');
  fail = true;
  const restarted = new ActionService(executors, ...stores(), Date.now, known);
  const catalog = await restarted.catalog(owner(), 5_000);
  const kitchen = catalog.find(row => row.id === 'light.kitchen.on')!;
  assert.equal(kitchen.available, true);
  assert.match(kitchen.reason!, /last known device list.*bridge down/);
  assert.equal((await restarted.run(owner(), 'light.living-room.off')).ok, true, 'the remembered id still runs (the executor decides)');
  const blank = new ActionService(executors, ...stores(), Date.now, fresh('none.json'));
  assert.equal((await blank.catalog(owner(), 5_000)).some(row => row.id === 'light.kitchen.on'), false, 'nothing remembered, nothing invented');
});

test('the catalog marks what each principal may run', async () => {
  const h = harness();
  const { key } = h.keys.mint({ label: 'lights', kinds: ['lights', 'light'] });
  const catalog = await h.service.catalog(keyPrincipal(key, 'http'), 5_000);
  assert.equal(catalog.find(row => row.id === 'gate.btzet')!.permitted, false);
  assert.equal(catalog.find(row => row.id === 'light.kitchen.on')!.permitted, true);
  assert.equal(catalog.find(row => row.id === 'tv.off')!.permitted, false);
  assert.equal(catalog.some(row => 'plan' in row), false, 'plans stay on the helm');
  const mine = await h.service.catalog(owner(), 5_000);
  assert.ok(mine.every(row => row.permitted));
  writeFileSync(fresh('noop'), '');
});

test('every key gate attempt reaches the owner: refusals and failures notify, throttled per key', async () => {
  let clock = Date.UTC(2026, 10, 28, 18, 0);
  const tracked: TrackedFix = { deviceId: 'phone', latitude: 32.08, longitude: 34.78, accuracy: 15, at: clock - 30_000 };
  const h = harness({}, { tracked, now: () => clock });
  const { key } = h.keys.mint({ label: 'Leaked', gates: ['btzet'] });
  const far = await h.service.run(keyPrincipal(key, 'http'), 'gate.btzet', { confirm: true });
  assert.equal(far.http, 403, 'tracked fix is far from home');
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].title, /refused for Key “Leaked”/);
  assert.match(h.notices[0].body, /from home.*revoke it/s);
  for (let i = 0; i < 3; i++) await h.service.run(keyPrincipal(key, 'http'), 'gate.btzet', { confirm: true });
  assert.equal(h.notices.length, 1, 'one refusal notice per key per 10 minutes');
  clock += 10 * 60_000 + 1;
  await h.service.run(keyPrincipal(key, 'http'), 'gate.btzet');
  assert.equal(h.notices.length, 2, 'a missing confirm is a refused gate attempt too');
  const failing = harness({ gate: async () => { throw new Error('PalGate did not confirm the command.'); } }, { now: () => clock });
  const { key: open } = failing.keys.mint({ label: 'Car', gates: ['btzet'], nearHome: 'off' });
  const failed = await failing.service.run(keyPrincipal(open, 'tasker'), 'gate.btzet', { confirm: true });
  assert.equal(failed.http, 502);
  assert.equal(failing.notices.length, 1);
  assert.match(failing.notices[0].title, /open attempt failed/);
  // The owner's own session is never notified, refused or not.
  const session = harness({}, { now: () => clock });
  await session.service.run(owner('app'), 'gate.btzet');
  assert.equal(session.notices.length, 0);
});
