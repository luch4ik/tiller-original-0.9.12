import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { anyPanelLit, blackoutArmed } from './deskPresence.js';

test('a lit panel is presence; all panels off is not; a non-list is unknown', () => {
  assert.equal(anyPanelLit([{ name: 'eDP-1', dpmsStatus: true }]), true);
  assert.equal(anyPanelLit([{ name: 'eDP-1', dpmsStatus: false }, { name: 'HDMI-A-1', dpmsStatus: true }]), true);
  assert.equal(anyPanelLit([{ name: 'eDP-1', dpmsStatus: false }]), false);
  assert.equal(anyPanelLit([]), null);
  assert.equal(anyPanelLit({ error: 'no instance' }), null);
});

test('blackout is armed exactly while its state file exists', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'desk-'));
  assert.equal(blackoutArmed(dir), false);
  mkdirSync(path.join(dir, 'nvx-blackout'));
  writeFileSync(path.join(dir, 'nvx-blackout', 'active'), '');
  assert.equal(blackoutArmed(dir), true);
});
