import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OwnedThreads } from './ownedThreads.js';

test('only explicitly created threads survive restart, rename and archive', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-owned-test-'));
  try {
    const file = path.join(dir, 'owned.json');
    const store = new OwnedThreads(file);
    store.update('foreign', { name: 'not ours' });
    store.record({ id: 'ours', preview: 'hello', turns: ['private transcript'] });
    store.update('ours', { name: 'Renamed' });
    const loaded = new OwnedThreads(file);
    assert.deepEqual(loaded.list(), [{ id: 'ours', preview: 'hello', name: 'Renamed', tillerOwned: true }]);
    loaded.update('ours', { archived: true });
    assert.deepEqual(new OwnedThreads(file).list(), []);
    loaded.update('ours', { archived: false });
    assert.equal(new OwnedThreads(file).list().length, 1);
    assert.equal(loaded.has('foreign'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
