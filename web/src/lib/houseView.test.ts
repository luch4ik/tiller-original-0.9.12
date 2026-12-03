import assert from 'node:assert/strict';
import test from 'node:test';
import type { TuyaDevice } from './client';
import { deviceFace, houseSummary, listsAsDevice, roomGroups, type HouseContext, type HouseLan } from './houseView';

const now = Date.parse('2026-11-28T18:00:00Z');
const live: HouseContext = { stale: false, lan: null, busy: false, now };
const elevenDaysAgo = now - 11 * 24 * 3600_000;

const v1 = (row: Partial<TuyaDevice>): TuyaDevice => ({ id: 'x', name: 'x', online: true, status: {}, ...row });

test('v1 rows: a single switch, named gangs, a Wi-Fi curtain', () => {
  const bedroom = deviceFace(v1({ id: 'b', name: 'bedroom light', category: 'kg', status: { switch_1: false } }), live);
  assert.deepEqual(bedroom.control, { type: 'switch', code: 'switch_1', on: false });
  assert.equal(bedroom.state, 'off');
  assert.equal(bedroom.room, 'bedroom');
  const main = deviceFace(v1({ id: 'm', name: 'Main light', category: 'kg', status: { switch_1: true, switch_2: false } }), live);
  assert.equal(main.control.type, 'gangs');
  assert.equal(main.state, 'kitchen on', 'the state names what is on — no key ever says "living off"');
  assert.equal(main.room, 'kitchen & living');
  assert.equal(deviceFace(v1({ name: '1 Curtain switch 2.4G', category: 'clkg', status: { control: 'stop', percent_state: 40 } }), live).state, '40% open · stopped');
});

test('an offline v1 device offers no control and says so', () => {
  const face = deviceFace(v1({ name: 'above bed', category: 'kg', online: false, status: {} }), live);
  assert.deepEqual(face.control, { type: 'none' });
  assert.equal(face.state, 'offline');
  assert.equal(houseSummary([face]).unreachable, true);
});

const lanRekey: HouseLan = { state: 'down', reason: 'key_rejected', reasonText: 'Re-pair detected', rekeyNeeded: true, lastOkAt: elevenDaysAgo };

test('v2 re-key: one banner, rows say when they were last seen and what they were', () => {
  const ctx = { ...live, lan: lanRekey };
  const bath = deviceFace({
    id: '000000000000000000000c', name: 'bathroom & laundry', kind: 'switch', online: false, status: {}, power: 'unknown',
    availability: 'unknown', reason: 'key_rejected', reasonText: 'Re-pair detected — Tiller needs the new Smart Life keys (re-key).',
    controllable: false, gangs: [{ code: 'switch_1', name: 'Laundry' }, { code: 'switch_2', name: 'Bathroom' }],
    lastSeenAt: elevenDaysAgo, lastKnown: { status: { switch_1: true, switch_2: true }, at: elevenDaysAgo }, stale: true,
  }, ctx);
  assert.deepEqual(bath.control, { type: 'none' }, 'controllable: false renders no actuator');
  assert.equal(bath.reach, 'unknown', 'key_rejected is unknown, never offline');
  assert.equal(bath.state, 'last seen 11d ago');
  assert.equal(bath.was, 'was on: Laundry, Bathroom');
  const uncovered = deviceFace({ id: 'p', name: 'Parking', kind: 'switch', online: false, availability: 'offline', reason: 'device_offline',
    reasonText: "The gateway can't reach this device.", controllable: false, lastSeenAt: elevenDaysAgo }, live);
  assert.equal(uncovered.state, "The gateway can't reach this device. · last seen 11d ago", 'without a banner the row carries the sentence');
});

test('v2 live: render by kind, gang names from the contract, the relay curtain by control', () => {
  const main = deviceFace({ id: 'm', name: 'Main light', kind: 'switch', online: true, controllable: true, status: { switch_1: true, switch_2: false },
    gangs: [{ code: 'switch_1', name: 'Kitchen' }, { code: 'switch_2', name: 'Living room' }] }, live);
  assert.deepEqual(main.control, { type: 'gangs', gangs: [{ code: 'switch_1', label: 'Kitchen', on: true }, { code: 'switch_2', label: 'Living room', on: false }] });
  assert.equal(main.state, 'Kitchen on');
  const curtain = deviceFace({ id: 'c', name: 'Kitchen curtain', kind: 'curtain', online: true, controllable: true, status: { switch_1: false, switch_2: false },
    controls: [{ code: 'control', type: 'enum', values: ['open', 'stop', 'close'] }] }, live);
  assert.deepEqual(curtain.control, { type: 'curtain', actions: ['open', 'stop', 'close'] });
  assert.equal(curtain.state, 'stopped');
  assert.equal(curtain.room, 'kitchen & living');
  const door = deviceFace({ id: 'd', name: 'Door Sensor', kind: 'door_sensor', online: true, status: { doorcontact_state: false, battery_percentage: 90 } }, live);
  assert.equal(door.state, 'closed · battery 90%');
  assert.equal(listsAsDevice({ id: 'g', name: 'Zigbee gateway', kind: 'gateway', online: false }), false);
  assert.deepEqual(roomGroups([main, door, curtain]).map((g) => g.room), ['kitchen & living', 'sensors']);
});
