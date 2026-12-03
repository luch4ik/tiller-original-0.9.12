import test from 'node:test';
import assert from 'node:assert/strict';
import { rankDevices, rankSuggestions } from './contextRanking.js';

const now = Date.parse('2026-09-10T21:10:00Z'); // 00:10 home time
const device = (id: string, online = true, power = 'off') => ({ id, name: id, online, power });
test('diagnostic canaries do not become habitual suggestions', () => {
  const rows = rankSuggestions([
    { preview: 'Reply with the single word: ready' },
    { preview: 'Reply with exactly: OK' },
    { preview: 'Help me plan this week' },
  ], now);
  assert.deepEqual(rows.map(s => s.text), ['Help me plan this week']);
});
test('active first, context next, offline last; stable ties', () => {
  const stats = { perSwitch: [{ deviceId: 'popular', code: 'switch_1', turnOns: 20 }] };
  const events = [1, 2, 3].map(day => ({ deviceId: 'night', code: 'switch_1', value: true, ts: now - day * 86400000 }));
  const rows = rankDevices([device('popular'), device('offline', false, 'on'), device('night'), device('active', true, 'on')], stats, events, now);
  assert.deepEqual(rows.map(d => d.id), ['active', 'night', 'popular', 'offline']);
  assert.equal(rows[1].contextReason, 'Used around this time');
  assert.equal(rows[3].active, false);
});
test('configuration chatter does not inflate use; duplicate events and future times excluded', () => {
  const event = { deviceId: 'lamp', code: 'switch_1', value: true, ts: now - 86400000, key: 'one' };
  const [row] = rankDevices([device('lamp')], { perSwitch: [
    { deviceId: 'lamp', code: 'switch_backlight', turnOns: 900 },
    { deviceId: 'lamp', code: 'switch_1', turnOns: 3 },
  ] }, [event, event, { ...event, key: 'future', ts: now + 5000 }], now);
  assert.equal(row.usageCount, 3);
  assert.equal(row.timeCount, 1);
  assert.notEqual(row.contextReason, 'Used around this time');
});
test('midnight wraps and second/millisecond timestamps match', () => {
  const [row] = rankDevices([device('lamp')], {}, [
    { deviceId: 'lamp', code: 'switch_1', value: true, ts: (now - 3600000) / 1000 },
    { deviceId: 'lamp', code: 'switch_1', value: true, ts: now - 86400000 },
  ], now);
  assert.equal(row.timeCount, 2);
});
test('unknown telemetry gives deterministic neutral ordering and no claims', () => {
  const rows = rankDevices([device('b'), device('a')], {}, [], now);
  assert.deepEqual(rows.map(d => d.id), ['a', 'b']);
  assert.equal(rows[0].contextReason, null);
});
test('suggestions retain Unicode, dedupe thread ids, use repetition and home hour', () => {
  const rows = rankSuggestions([
    { id: 'a', preview: 'תכנן את היום שלי', createdAt: (now - 86400000) / 1000 },
    { id: 'a', preview: 'תכנן את היום שלי', createdAt: (now - 86400000) / 1000 },
    { id: 'b', name: 'תכנן את היום שלי', createdAt: now - 2 * 86400000 },
    { id: 'c', preview: 'Explain a different topic', createdAt: now - 10 * 3600000 },
  ], now);
  assert.equal(rows[0].count, 2);
  assert.equal(rows[0].reason, 'Around this time');
  assert.equal(rows[0].text, 'תכנן את היום שלי');
  assert.equal(rows.length, 2);
});
test('suggestions skip thread ids and assistant greetings', () => {
  const rows = rankSuggestions([
    { id: 'a', preview: 'tiller-mu7ug172-keouqq', createdAt: now - 3600000 },
    { id: 'b', preview: 'Hola, ¿en qué te puedo ayudar hoy?', createdAt: now - 3600000 },
    { id: 'c', preview: 'Hello! How can I help you today?', createdAt: now - 3600000 },
    { id: 'd', preview: 'Turn off the kitchen lights', createdAt: now - 3600000 },
  ], now);
  assert.deepEqual(rows.map(r => r.text), ['Turn off the kitchen lights']);
});
