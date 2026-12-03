import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// A fake `homectl` (what "ssh partsbox bin/homectl" runs): logs its argv and
// answers from FAKE_HOMECTL_MODE. No partsbox, no devices.
const dir = mkdtempSync(path.join(tmpdir(), 'homectl-'));
const log = path.join(dir, 'calls.log');
const fake = path.join(dir, 'homectl');
writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const mode = fs.existsSync(${JSON.stringify(path.join(dir, 'mode'))}) ? fs.readFileSync(${JSON.stringify(path.join(dir, 'mode'))}, 'utf8').trim() : 'ok';
const targets = { targets: {
  kitchen: { device_id: '000000000000000000000f', code: 'switch_1', label: 'Kitchen' },
  garden: { device_id: '0000000000000000000017', code: 'switch_1', label: 'Garden' },
  outside: { device_id: 'bfnewoutside0000000001', code: 'switch_1', label: 'Outside' } },
  kitchen_curtain: '0000000000000000000015', curtain2: '0000000000000000000010' };
if (args[0] === 'targets') {
  if (mode === 'legacy') { process.stderr.write('usage'); process.exit(2); }
  process.stdout.write(JSON.stringify(targets)); process.exit(0);
}
if (args[0] === 'status') {
  const dark = mode === 'key_rejected';
  const row = (status) => dark ? { state: 'key_rejected', status: {} } : { state: 'ok', status };
  process.stdout.write(JSON.stringify({ ok: !dark, reason: dark ? 'key_rejected' : null, devices: {
    000000000000000000000f: row({ switch_1: true, switch_2: false, switch_backlight: false }),
    0000000000000000000017: row({ switch_1: false }),
    0000000000000000000010: row({ control: 'stop', percent_control: 100 }) } }));
  process.exit(dark ? 3 : 0);
}
if (mode === 'key_rejected') { process.stderr.write('error: kitchen: rejected [key_rejected]'); process.exit(3); }
process.stdout.write('done'); process.exit(0);
`);
chmodSync(fake, 0o755);
process.env.TILLER_HOMECTL = fake;
const lan = await import('./homeLan.js');

function scenario(mode: string): void {
  writeFileSync(path.join(dir, 'mode'), mode);
  if (existsSync(log)) rmSync(log);
  lan.resetLanTargets();
}

function calls(): string[][] {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

test('commands follow the target map from the partsbox key file', async () => {
  scenario('ok');
  assert.equal(await lan.lanCommand('0000000000000000000017', 'switch_1', true), true);
  assert.equal(await lan.lanCommand('bfnewoutside0000000001', 'switch_1', false), true);   // a re-paired id
  assert.equal(await lan.lanCommand('0000000000000000000015', 'switch_2', true), true);     // relay -> motor action
  assert.equal(await lan.lanCommand('0000000000000000000015', 'switch_1', false), true);
  assert.equal(await lan.lanCommand('0000000000000000000015', 'control', 'close'), true);
  assert.equal(await lan.lanCommand('0000000000000000000010', 'percent_control', 30), true);
  assert.equal(await lan.lanCommand('0000000000000000000010', 'percent_control', true), false);
  assert.equal(await lan.lanCommand('0000000000000000000017', 'switch_1', 'on'), false);
  assert.equal(await lan.lanCommand('bfunknown000000000000', 'switch_1', true), false);
  assert.deepEqual(calls(), [['targets', '--json'], ['on', 'garden'], ['off', 'outside'], ['curtain', 'open'],
    ['curtain', 'stop'], ['curtain', 'close'], ['curtain2', 'pct', '30']]);
});

test('an older partsbox without `targets` falls back to the built-in map', async () => {
  scenario('legacy');
  assert.equal(await lan.lanCommand('0000000000000000000013', 'switch_1', true), true);
  assert.deepEqual(calls().at(-1), ['on', 'outside']);
});

test('a LAN failure carries homectl\'s reason', async () => {
  scenario('key_rejected');
  await assert.rejects(lan.lanCommand('000000000000000000000f', 'switch_1', false),
    (error: unknown) => error instanceof lan.LanError && error.reason === 'key_rejected');
});

test('shadow is one fresh JSON read, and a dark device is an error with a reason', async () => {
  scenario('ok');
  assert.deepEqual(await lan.lanShadow('000000000000000000000f'), { switch_1: true, switch_2: false, switch_backlight: false });
  assert.deepEqual(calls().at(-1), ['status', '--json', '--no-sensors']);
  assert.equal(await lan.lanShadow('bfunknown000000000000'), null);
  scenario('key_rejected');
  await assert.rejects(lan.lanShadow('000000000000000000000f'),
    (error: unknown) => error instanceof lan.LanError && error.reason === 'key_rejected');
});

test('enrichment patches only what this helm can fix', async () => {
  scenario('ok');
  const rows: any[] = [
    { id: '000000000000000000000f', online: false, status: {}, reason: 'hub_unreachable', reasonText: 'x', controls: [{}] },
    { id: '0000000000000000000017', online: false, status: {}, reason: 'key_rejected', reasonText: 'y' },
    { id: '0000000000000000000010', online: false, status: {} },   // a v1 bridge row
  ];
  await lan.lanEnrichSnapshot(rows);
  assert.equal(rows[0].online, true);
  assert.equal(rows[0].power, 'on');
  assert.equal(rows[0].reason, null);
  assert.equal(rows[0].controllable, true);
  assert.equal(rows[1].online, false);                // a rejected key is the same fault from here
  assert.equal(rows[1].reason, 'key_rejected');
  assert.equal(rows[2].online, true);
  assert.deepEqual(rows[2].status, { control: 'stop', percent_control: 100 });
  assert.equal(calls().filter(call => call[0] === 'status').length, 1);   // one read for all rows
  const healthy: any[] = [{ id: '000000000000000000000f', online: true, status: { switch_1: true }, reason: null }];
  scenario('ok');
  await lan.lanEnrichSnapshot(healthy);
  assert.equal(calls().filter(call => call[0] === 'status').length, 0);   // nothing to fix: no LAN read
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
