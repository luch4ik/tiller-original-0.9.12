import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readJsonState, writeJsonAtomic } from './stateFile.js';
import { OwnedThreads } from './ownedThreads.js';
import { CallHistory } from './callHistory.js';

const quiet = <T,>(work: () => T): T => {
  const errors = console.error;
  console.error = () => {};
  try { return work(); } finally { console.error = errors; }
};

test('atomic writes leave no temporary file and keep state owner-only', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-state-test-'));
  try {
    const file = path.join(dir, 'nested', 'state.json');
    writeJsonAtomic(file, [{ id: 'a' }]);
    writeJsonAtomic(file, [{ id: 'b' }]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [{ id: 'b' }]);
    assert.deepEqual(readdirSync(path.dirname(file)), ['state.json']);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a missing file is empty state; a damaged one is set aside, never thrown', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-state-test-'));
  try {
    const list = (value: unknown) => { if (!Array.isArray(value)) throw new Error('not a list'); return value; };
    assert.equal(readJsonState(path.join(dir, 'absent.json'), list, 'test'), null);
    for (const [name, body] of [['torn.json', '[{"id":'], ['shape.json', '{"id":"a"}']]) {
      const file = path.join(dir, name);
      writeFileSync(file, body);
      assert.equal(quiet(() => readJsonState(file, list, 'test')), null);
      const aside = readdirSync(dir).filter(entry => entry.startsWith(`${name}.corrupt-`));
      assert.equal(aside.length, 1);
      assert.equal(readFileSync(path.join(dir, aside[0]), 'utf8'), body);
    }
    // A directory where the file should be cannot be read either: same answer.
    const blocked = path.join(dir, 'blocked.json');
    writeJsonAtomic(path.join(blocked, 'inner.json'), []);
    assert.equal(quiet(() => readJsonState(blocked, list, 'test')), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('owned threads and call history recover from a torn file instead of crashing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-state-test-'));
  try {
    writeFileSync(path.join(dir, 'owned.json'), '[{"id":"ours"');
    const owned = quiet(() => new OwnedThreads(path.join(dir, 'owned.json')));
    assert.deepEqual(owned.list(), []);
    owned.record({ id: 'fresh' });
    assert.equal(new OwnedThreads(path.join(dir, 'owned.json')).has('fresh'), true);

    writeFileSync(path.join(dir, 'call-history.json'), '{"not":"a list"}');
    const calls = quiet(() => new CallHistory(dir));
    assert.deepEqual(calls.list(), []);
    assert.equal(readdirSync(dir).filter(entry => entry.startsWith('call-history.json.corrupt-')).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
