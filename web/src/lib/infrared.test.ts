import assert from 'node:assert/strict';
import test from 'node:test';
import { infraredControls, parseInfrared, type InfraredRemote } from './infrared.js';

const remote: InfraredRemote = { id: '000000000000000000000b', name: 'Audio', kind: 'audio', available: true, keys: ['volup', 'voldown', 'mute'] };

test('volume keys match actual learned aliases without inventing capabilities', () => {
  assert.deepEqual(infraredControls(remote).map(control => control.key), ['voldown', 'mute', 'volup']);
  assert.deepEqual(infraredControls({ ...remote, keys: ['mute'] }).map(control => control.key), ['mute']);
  assert.deepEqual(infraredControls({ ...remote, keys: ['volume+', 'volume-'] }).map(control => control.key), ['volume-', 'volume+']);
});

test('AC controls send exact presets and never infer a setpoint', () => {
  assert.deepEqual(infraredControls({ ...remote, kind: 'ac', keys: ['cool_24_auto', 'off'] }), [
    { label: 'cool 24 auto', key: 'cool_24_auto', group: 'Presets' }, { label: 'off', key: 'off', group: 'Presets' },
  ]);
});

test('TV and soundbar retain every learned key once with useful groups', () => {
  const keys = ['power', 'source', 'up', 'enter', 'ch+', 'play_pause', 'night_mode', '1'];
  const controls = infraredControls({ ...remote, kind: 'tv', keys });
  assert.deepEqual(new Set(controls.map(c => c.key)), new Set(keys));
  assert.equal(controls.length, keys.length);
  assert.equal(controls.find(c => c.key === 'enter')?.label, 'OK');
  assert.equal(controls.find(c => c.key === 'ch+')?.group, 'Channels');
  assert.equal(controls.find(c => c.key === 'night_mode')?.group, 'Other buttons');
  assert.deepEqual(infraredControls({ ...remote, keys: [] }), []);
});

test('IR capabilities reject stale, duplicate and malformed data', () => {
  const snapshot = { observedAt: Date.now(), remotes: [remote] };
  assert.equal(parseInfrared(snapshot)[0].available, true);
  assert.equal(parseInfrared({ ...snapshot, remotes: [{ ...remote, keys: [] }] })[0].available, false);
  for (const value of [null, {}, { ...snapshot, observedAt: 1 }, { ...snapshot, remotes: [remote, remote] },
    { ...snapshot, remotes: [{ ...remote, keys: ['raw;send'] }] }]) assert.throws(() => parseInfrared(value));
});
