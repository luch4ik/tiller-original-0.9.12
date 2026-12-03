import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { AutomationStore, evaluateCondition, usesLocation, validateCondition, type AutomationRun, type Condition, type DeviceNeeds } from './automations.js';
import { automationToolAuth, registerAutomations } from './automationRoutes.js';
import { isolatedEndpoint } from './isolation.js';

const ADDRESS = 'AA:BB:CC:DD:EE:FF';
const bt: Condition = { type: 'bluetooth', address: ADDRESS, state: 'connected' };
const location: Condition = { type: 'location', latitude: 0, longitude: 0, radiusMeters: 200, state: 'inside' };
const wait = () => new Promise(resolve => setImmediate(resolve));
function fixture(t: any, execute?: (run: AutomationRun) => Promise<any>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-automations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-10-11T05:00:00Z');
  const runs: AutomationRun[] = [];
  const file = path.join(dir, 'rules.json');
  const store = new AutomationStore(file, async (_rule, run, link) => { runs.push(run); link('hermes-test-' + run.id); return execute ? execute(run) : { status: 'completed' }; }, () => now);
  const register = (enabled = true, capabilities = { bluetooth: true, location: true }) => store.register({ id: 'phone', label: 'Phone', timezone: 'Asia/Jerusalem', enabled, capabilities, bluetoothDevices: [{ address: ADDRESS, name: 'Car' }] });
  register();
  const event = (data: object) => store.ingest({ deviceId: 'phone', events: [{ id: 'event-' + (++now), at: now, ...data }] });
  const create = (when: Condition = bt, extra = {}) => store.create({ name: 'Test', instruction: 'Tell me my reminders', deviceId: 'phone', when, ...extra }).rule;
  return { store, file, runs, event, create, register, now: () => now, advance: (ms: number) => { now += ms; } };
}

test('a real Bluetooth transition runs any saved Hermes instruction once, with a linked chat', async t => {
  const f = fixture(t); f.create();
  const body = { deviceId: 'phone', events: [{ id: 'first', at: f.now()+1, type: 'bluetooth', address: ADDRESS, connected: true }] };
  f.advance(1); assert.equal(f.store.ingest(body).accepted, 1); await wait();
  assert.equal(f.runs.length, 1); assert.equal(f.runs[0].instruction, 'Tell me my reminders');
  assert.equal(f.store.snapshot().runs[0].status, 'completed');
  assert.match(f.store.snapshot().runs[0].threadId!, /^hermes-test-/);
  assert.equal(f.store.ingest(body).ignored, 1); f.store.tick(); await wait(); assert.equal(f.runs.length, 1);
});
test('snapshots establish a baseline; disconnect and reconnect fire only on the next transition', async t => {
  const f = fixture(t); f.create(); f.event({ type: 'bluetooth', address: ADDRESS, connected: true, snapshot: true }); await wait();
  assert.equal(f.runs.length, 0);
  f.event({ type: 'bluetooth', address: ADDRESS, connected: false });
  f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait(); assert.equal(f.runs.length, 1);
});
test('AND/OR combines Bluetooth, fresh location and local time with a single rising edge', async t => {
  const f = fixture(t);
  f.create({ all: [bt, { any: [location, { type: 'time', timezone: 'Asia/Jerusalem', after: '20:00', before: '23:00' }] }] });
  f.event({ type: 'location', latitude: 0, longitude: 0.02, accuracy: 10 });
  f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait(); assert.equal(f.runs.length, 0);
  f.event({ type: 'location', latitude: 0, longitude: 0, accuracy: 10 }); await wait(); assert.equal(f.runs.length, 1);
  f.event({ type: 'location', latitude: 0, longitude: 0.0001, accuracy: 10 }); await wait(); assert.equal(f.runs.length, 1);
});
test('uncertain GPS boundary fixes preserve the last stable side of a fence', async t => {
  const f = fixture(t); f.create(location);
  f.event({ type: 'location', latitude: 0, longitude: 0.004, accuracy: 20 });
  f.event({ type: 'location', latitude: 0, longitude: 0.0018, accuracy: 40 });
  f.event({ type: 'location', latitude: 0, longitude: 0, accuracy: 20 }); await wait(); assert.equal(f.runs.length, 1);
  f.advance(61000);
  f.event({ type: 'location', latitude: 0, longitude: 0.0018, accuracy: 40 });
  f.event({ type: 'location', latitude: 0, longitude: 0, accuracy: 20 }); await wait(); assert.equal(f.runs.length, 1);
});
test('old, out-of-order, future and permission-disabled observations cannot fire', async t => {
  const f = fixture(t); f.create();
  f.event({ type: 'bluetooth', address: ADDRESS, connected: false, snapshot: true });
  for (const at of [f.now()-600000, f.now()-1, f.now()+600000]) f.event({ type: 'bluetooth', at, address: ADDRESS, connected: true });
  f.register(true, { bluetooth: false, location: true }); f.event({ type: 'bluetooth', address: ADDRESS, connected: true });
  await wait(); assert.equal(f.runs.length, 0);
});
test('stale or missing combined sensor evidence fails closed', async t => {
  const f = fixture(t); f.create({ all: [bt, location] });
  f.event({ type: 'location', latitude: 0, longitude: 0, accuracy: 10 }); f.advance(11*60000);
  f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait(); assert.equal(f.runs.length, 0);
});
test('Bluetooth state persists while phone heartbeats stay fresh', async t => {
  const f = fixture(t); f.event({ type: 'bluetooth', address: ADDRESS, connected: true, snapshot: true });
  f.create({ all: [bt, { type: 'time', timezone: 'UTC', at: '05:20' }] });
  f.advance(15*60000); f.register(); f.store.tick();
  f.advance(5*60000); f.store.tick(); await wait(); assert.equal(f.runs.length, 1);
});
test('a heartbeat on an exact schedule minute does not swallow its action', async t => {
  const f = fixture(t); f.create({ type: 'time', timezone: 'UTC', at: '05:15' });
  f.advance(15*60000); f.register(); f.store.tick(); await wait(); assert.equal(f.runs.length, 1);
});
test('an unrelated startup Bluetooth snapshot cannot swallow a due time action', async t => {
  const f = fixture(t); f.create({ type: 'time', timezone: 'UTC', at: '05:01' });
  f.advance(60000); f.event({ type: 'bluetooth', address: ADDRESS, connected: true, snapshot: true }); await wait(); assert.equal(f.runs.length, 1);
});
test('revoking permissions clears observations so a later grant cannot revive stale conditions', async t => {
  const f = fixture(t); f.event({ type: 'bluetooth', address: ADDRESS, connected: true, snapshot: true });
  f.create({ all: [bt, { type: 'time', timezone: 'UTC', at: '05:15' }] });
  f.register(true, { bluetooth: false, location: true }); f.register(); f.advance(15*60000); f.store.tick(); await wait(); assert.equal(f.runs.length, 0);
});
test('a fresh Bluetooth edge after an expired heartbeat can fire, without trusting old location', async t => {
  const f = fixture(t); f.create();
  f.event({ type: 'bluetooth', address: ADDRESS, connected: false, snapshot: true }); f.advance(46*60000); f.store.tick();
  f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait(); assert.equal(f.runs.length, 1);
});
test('the repeated daylight-saving hour does not run an exact-time action twice', async t => {
  const f = fixture(t); f.advance(Date.parse('2026-11-01T05:29:00Z') - f.now());
  f.register(); f.create({ type: 'time', timezone: 'America/New_York', at: '01:30' });
  f.advance(60000); f.store.tick(); await wait(); assert.equal(f.runs.length, 1);
  f.advance(60000); f.store.tick(); f.advance(59*60000); f.store.tick(); await wait(); assert.equal(f.runs.length, 1);
});
test('time matches IANA timezone, weekdays and the starting day of overnight windows', () => {
  const c = validateCondition({ type: 'time', timezone: 'Asia/Jerusalem', at: '08:30', days: [0] });
  assert.equal(evaluateCondition(c, undefined, undefined, Date.parse('2026-10-11T05:30Z')), true);
  assert.equal(evaluateCondition(c, undefined, undefined, Date.parse('2026-10-12T05:30Z')), false);
  const overnight = validateCondition({ type: 'time', timezone: 'UTC', after: '22:00', before: '06:00', days: [6] });
  assert.equal(evaluateCondition(overnight, undefined, undefined, Date.parse('2026-10-11T02:00Z')), true);
  assert.equal(evaluateCondition(overnight, undefined, undefined, Date.parse('2026-10-11T22:00Z')), false);
  const winter = validateCondition({ type: 'time', timezone: 'Asia/Jerusalem', at: '08:30' });
  assert.equal(evaluateCondition(winter, undefined, undefined, Date.parse('2026-12-01T06:30Z')), true);
});
test('cooldown, pause and optimistic revisions govern subsequent transitions', async t => {
  const f = fixture(t), rule = f.create();
  f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait();
  f.event({ type: 'bluetooth', address: ADDRESS, connected: false }); f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait(); assert.equal(f.runs.length, 1);
  const paused = f.store.update(rule.id, { enabled: false, revision: 1 }).rule;
  assert.throws(() => f.store.update(rule.id, { enabled: true, revision: 1 }), /changed/);
  f.advance(61000); f.event({ type: 'bluetooth', address: ADDRESS, connected: false }); f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait(); assert.equal(f.runs.length, 1);
  f.store.update(rule.id, { enabled: true, revision: paused.revision });
  f.event({ type: 'bluetooth', address: ADDRESS, connected: false }); f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait(); assert.equal(f.runs.length, 2);
});
test('rules and history persist; a possibly executed action is never replayed after restart', async t => {
  const f = fixture(t, async () => new Promise(() => {})); f.create(); f.event({ type: 'bluetooth', address: ADDRESS, connected: true }); await wait();
  let replayed = false;
  const recovered = new AutomationStore(f.file, async () => { replayed = true; return { status: 'completed' }; }, f.now);
  recovered.tick(); await wait(); assert.equal(replayed, false);
  assert.equal(recovered.snapshot().rules.length, 1); assert.equal(recovered.snapshot().runs[0].status, 'unknown');
  assert.match(recovered.snapshot().runs[0].error!, /not retried/);
});
test('validation rejects unknown operators, ambiguous time windows and invented devices; identical create is idempotent', t => {
  const f = fixture(t); assert.throws(() => f.create({ type: 'wifi' } as any), /Supported/);
  assert.throws(() => validateCondition({ all: [], any: [] }), /exactly one/);
  assert.throws(() => validateCondition({ type: 'time', timezone: 'Moon', at: '08:00' }), /IANA/);
  assert.throws(() => validateCondition({ type: 'time', timezone: 'UTC', after: '08:00', before: '08:00' }), /differ/);
  assert.throws(() => f.create(bt, { deviceId: 'invented' }), /not registered/);
  assert.equal(f.create().id, f.create().id); assert.equal(f.store.snapshot().rules.length, 1);
  assert.throws(() => f.store.removeDevice('phone'), /Delete this phone/);
  assert.throws(() => f.store.ingest({ deviceId: 'phone', events: [{ id: 'ok', at: f.now(), type: 'bluetooth', address: ADDRESS, connected: true }, { type: 'wrong' }] }));
  assert.equal(f.store.snapshot().runs.length, 0);
  f.store.remove(f.store.snapshot().rules[0].id); f.store.removeDevice('phone'); assert.equal(f.store.snapshot().devices.length, 0);
});
test('tool credentials work only on tool endpoint; isolated workspace exposes only its own automation API', async t => {
  const f = fixture(t), key = 'a'.repeat(64), app = express(); app.use(express.json());
  registerAutomations(app, (_req, res) => { res.status(401).end(); }, f.store, key);
  app.get('/other', automationToolAuth('b'.repeat(64)), (_req, res) => { res.json({ ok: true }); });
  const server = app.listen(0, '127.0.0.1'); await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + (server.address() as any).port;
  const request = (route: string, token: string) => fetch(base + route, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'devices' }) });
  assert.equal((await request('/api/automations/tool', key)).status, 200);
  assert.equal((await request('/api/automations/tool', 'phone-token')).status, 401);
  assert.equal((await request('/api/automations/devices', key)).status, 401);
  assert.equal(isolatedEndpoint('POST', '/api/automations/events'), true);
  assert.equal(isolatedEndpoint('POST', '/api/automations/tool'), true);
  assert.equal(isolatedEndpoint('POST', '/api/automations/../deploy'), false);
});
test('a phone is told to collect location only while an enabled rule of its own reads it', async t => {
  const f = fixture(t);
  // No rules at all (the owner's helm, 2026-10-24): registration and uploads both say location is not needed.
  assert.deepEqual(f.register().needs, { location: false });
  assert.deepEqual(f.event({ type: 'bluetooth', address: ADDRESS, connected: true }).needs, { location: false });
  const btOnly = f.create();
  assert.deepEqual(f.store.needs('phone'), { location: false });
  const nested = f.create({ any: [bt, { all: [{ type: 'time', timezone: 'UTC', at: '07:00' }, location] }] }, { name: 'Nested' });
  assert.equal(usesLocation(nested.when), true);
  assert.equal(usesLocation(btOnly.when), false);
  assert.deepEqual(f.register().needs, { location: true });
  assert.deepEqual(f.event({ type: 'location', latitude: 0, longitude: 0, accuracy: 10 }).needs, { location: true });
  // Pausing or deleting the only location rule stops collection; another phone's rule never counts.
  f.store.update(nested.id, { enabled: false });
  assert.deepEqual(f.store.needs('phone'), { location: false });
  f.store.update(nested.id, { enabled: true });
  assert.deepEqual(f.store.needs('phone'), { location: true });
  assert.deepEqual(f.store.needs('other-phone'), { location: false });
  f.store.remove(nested.id);
  assert.deepEqual(f.store.needs('phone'), { location: false });
});
test('rule changes that move a phone\'s needs are announced once, from routes and from the tool', async t => {
  const f = fixture(t), key = 'k'.repeat(64), app = express(); app.use(express.json());
  const heard: [string, DeviceNeeds][] = [];
  registerAutomations(app, (_req, _res, next) => next(), f.store, key, (deviceId, needs) => heard.push([deviceId, needs]));
  const server = app.listen(0, '127.0.0.1'); await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + (server.address() as any).port;
  const post = (route: string, body: object, token = '') => fetch(base + route, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const rule = { name: 'Home', instruction: 'Lights on', deviceId: 'phone', when: location };
  const created: any = await (await post('/api/automations/rules', rule)).json();
  assert.deepEqual(heard, [['phone', { location: true }]]);
  await post('/api/automations/rules', rule); // identical create: nothing moved
  await post('/api/automations/rules', { name: 'Car', instruction: 'Music', deviceId: 'phone', when: bt });
  assert.equal(heard.length, 1);
  assert.equal((await post('/api/automations/rules/' + created.rule.id, { enabled: 'nope' })).status, 400);
  assert.equal(heard.length, 1, 'a refused change announces nothing');
  await post('/api/automations/tool', { action: 'update', id: created.rule.id, rule: { enabled: false } }, key);
  assert.deepEqual(heard[1], ['phone', { location: false }]);
  await post('/api/automations/tool', { action: 'update', id: created.rule.id, rule: { enabled: true } }, key);
  await fetch(base + '/api/automations/rules/' + created.rule.id, { method: 'DELETE' });
  assert.deepEqual(heard.slice(2), [['phone', { location: true }], ['phone', { location: false }]]);
});
