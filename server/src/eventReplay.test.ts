import test from 'node:test';
import assert from 'node:assert/strict';
import { EventReplay, RETAINED_METHODS } from './eventReplay.js';

const ALERTS = new Set(['tiller/notify']);
const AWAY = new Set(['tiller/notify', 'tiller/automations']);
const tokens = (hub: EventReplay, count: number) => { for (let i = 0; i < count; i++) hub.record('item/agentMessage/delta', { threadId: 'hermes-a', delta: 'x' }); };
const notify = (hub: EventReplay, tag: string) => hub.record('tiller/notify', { title: 'Approval needed', body: '', tag, actions: [] }).event;

test('an alert-only stream replays the alert it missed even after a token burst rolled the global window over', () => {
  const hub = new EventReplay({ limit: 50 });
  tokens(hub, 10);
  const cursor = hub.seq; // the away listener's last ping
  tokens(hub, 30);
  const missed = notify(hub, 'tiller-approval-hermes-a-1');
  tokens(hub, 400); // a busy Hermes turn: every token is its own event
  const replay = hub.replay({ lastSeen: cursor, boot: 'this', only: ALERTS });
  assert.deepEqual(replay, { events: [missed], resync: false });
  // The full stream's window really did roll over: that client must re-read.
  assert.equal(hub.replay({ lastSeen: cursor, boot: 'this', only: null }).resync, true);
  // The away listener also asks for automation changes; both are alert-class.
  assert.deepEqual(hub.replay({ lastSeen: cursor, boot: 'this', only: AWAY }).events, [missed]);
});

test('an unfiltered or token-filtered stream keeps the old replay rules', () => {
  const hub = new EventReplay({ limit: 50 });
  tokens(hub, 20);
  const cursor = hub.seq;
  const alert = notify(hub, 't');
  tokens(hub, 5);
  const full = hub.replay({ lastSeen: cursor, boot: 'this', only: null });
  assert.equal(full.resync, false);
  assert.equal(full.events.length, 6);
  assert.equal(full.events[0], alert);
  const mixed = hub.replay({ lastSeen: cursor, boot: 'this', only: new Set(['tiller/notify', 'item/agentMessage/delta']) });
  assert.equal(mixed.events.length, 6, 'a filter naming any non-alert method replays from the global window');
  tokens(hub, 100);
  assert.deepEqual(hub.replay({ lastSeen: cursor, boot: 'this', only: new Set(['item/agentMessage/delta']) }), { events: [], resync: true });
  assert.deepEqual(hub.replay({ lastSeen: 0, boot: 'unknown', only: null }), { events: [], resync: false }, 'a first connection replays nothing');
  assert.deepEqual(hub.replay({ lastSeen: Number.NaN, boot: 'unknown', only: ALERTS }), { events: [], resync: false });
});

test('a cursor from another boot gets this boot\'s alerts, flagged resync', () => {
  const hub = new EventReplay();
  const first = notify(hub, 'a');
  tokens(hub, 3);
  const second = notify(hub, 'b');
  // `?bootId=` named the previous process; or its old cursor is ahead of this boot's counter.
  assert.deepEqual(hub.replay({ lastSeen: 2, boot: 'other', only: ALERTS }), { events: [first, second], resync: true });
  assert.deepEqual(hub.replay({ lastSeen: 90_000, boot: 'unknown', only: ALERTS }), { events: [first, second], resync: true });
  assert.deepEqual(hub.replay({ lastSeen: 90_000, boot: 'unknown', only: null }), { events: [], resync: true });
});

test('a stream that connected before this boot\'s first event resumes from 0 by naming the boot', () => {
  const hub = new EventReplay();
  // Its ready frame said seq 0; then an alert came while it was reconnecting.
  const alert = notify(hub, 'a');
  assert.deepEqual(hub.replay({ lastSeen: 0, boot: 'this', only: ALERTS }), { events: [alert], resync: false });
  assert.deepEqual(hub.replay({ lastSeen: 0, boot: 'this', only: null }), { events: [alert], resync: false });
  assert.deepEqual(hub.replay({ lastSeen: 0, boot: 'unknown', only: ALERTS }), { events: [], resync: false });
  assert.deepEqual(hub.replay({ lastSeen: 0, boot: 'other', only: ALERTS }), { events: [alert], resync: true });
});

test('the alert window is bounded by count and age; what it no longer covers is a resync with the newest alerts', () => {
  let now = 1_000_000;
  const hub = new EventReplay({ retainedLimit: 3, retainedMaxAgeMs: 60_000, resyncReplayLimit: 2, now: () => now });
  tokens(hub, 2);
  const a = notify(hub, 'a');
  const b = notify(hub, 'b');
  const c = notify(hub, 'c');
  const d = notify(hub, 'd'); // evicts a
  assert.deepEqual(hub.replay({ lastSeen: a.seq, boot: 'this', only: ALERTS }), { events: [b, c, d], resync: false });
  const behind = hub.replay({ lastSeen: a.seq - 1, boot: 'this', only: ALERTS });
  assert.equal(behind.resync, true, 'alert a fell out of the window');
  assert.deepEqual(behind.events, [c, d], 'an incomplete replay brings only the newest alerts');
  now += 61_000; // every alert is now stale news
  assert.deepEqual(hub.replay({ lastSeen: d.seq, boot: 'this', only: ALERTS }), { events: [], resync: false });
  assert.deepEqual(hub.replay({ lastSeen: c.seq, boot: 'this', only: ALERTS }), { events: [], resync: true });
});

test('an alert too large to keep for hours moves the window floor instead of leaving a silent hole', () => {
  const hub = new EventReplay({ retainedMaxBytes: 2_000 });
  tokens(hub, 1);
  const cursor = hub.seq;
  hub.record('tiller/approvalRequested', { id: 1, params: { changes: [{ diff: 'x'.repeat(5_000) }] } });
  const alert = notify(hub, 'tiller-approval-x-1');
  const replay = hub.replay({ lastSeen: cursor, boot: 'this', only: new Set(['tiller/approvalRequested', 'tiller/notify']) });
  assert.equal(replay.resync, true);
  assert.deepEqual(replay.events, [alert]);
  assert.equal(hub.replay({ lastSeen: hub.seq - 1, boot: 'this', only: ALERTS }).resync, false);
});

test('record serialises the wire frame once and stamps increasing ids', () => {
  const hub = new EventReplay();
  const { event, data } = hub.record('tiller/notify', { title: 'Hi' });
  assert.equal(event.seq, 1);
  assert.deepEqual(JSON.parse(data), { seq: 1, method: 'tiller/notify', params: { title: 'Hi' } });
  assert.equal(hub.record('turn/completed', {}).event.seq, 2);
  assert.equal(hub.seq, 2);
  for (const method of ['tiller/notify', 'tiller/automations', 'tiller/approvalRequested', 'tiller/clarifyRequested']) assert.ok(RETAINED_METHODS.has(method));
  assert.equal(RETAINED_METHODS.has('item/agentMessage/delta'), false);
});
