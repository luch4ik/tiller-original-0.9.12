import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_RETENTION_MS, UploadStore, uploadRetention } from './uploads.js';

test('upload retention survives reopening, protects credentials, and preserves unowned files', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'tiller-upload-test-'));
  try {
    let now = 1000;
    const store = new UploadStore(directory, () => now);
    const upload = store.put(Buffer.from('test photo bytes'), '../../photo.jpg');
    const unrelated = path.join(directory, 'owner.txt');
    writeFileSync(unrelated, 'preserve');
    assert.equal(statSync(upload.path).mode & 0o777, 0o600);
    assert.equal(store.cleanup(), 0);
    now = upload.expiresAt!;
    assert.equal(new UploadStore(directory, () => now).cleanup(), 1);
    assert.equal(existsSync(upload.path), false);
    assert.equal(existsSync(unrelated), true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('indexed uploads inside hidden state directories remain readable; unowned files do not', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tiller-hidden-upload-'));
  try {
    const directory = path.join(root, '.config', 'tiller', 'uploads');
    const store = new UploadStore(directory);
    const bytes = Buffer.alloc(17_000_000, 7);
    const upload = store.put(bytes, 'photo.jpg');
    assert.deepEqual(new UploadStore(directory).read(upload.path), bytes);
    const unowned = path.join(directory, 'secret.jpg');
    writeFileSync(unowned, 'not an upload');
    assert.throws(() => store.read(unowned), /missing or expired/);
    assert.throws(() => store.read(path.join(root, 'secret.jpg')), /missing or expired/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('owner store keeps uploads forever, including entries stamped under the old seven-day rule', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'tiller-upload-forever-'));
  try {
    let now = 1000;
    const weekly = new UploadStore(directory, () => now);
    const old = weekly.put(Buffer.from('old photo'), 'photo.png');
    const forever = new UploadStore(directory, () => now, null);
    const fresh = forever.put(Buffer.from('new photo'), 'photo.png');
    assert.equal(fresh.expiresAt, null);
    now = old.expiresAt! + 365 * 24 * 60 * 60_000;
    assert.equal(new UploadStore(directory, () => now, null).cleanup(), 0);
    assert.deepEqual(new UploadStore(directory, () => now, null).read(old.path), Buffer.from('old photo'));
    assert.deepEqual(new UploadStore(directory, () => now, null).read(fresh.path), Buffer.from('new photo'));
    // A seven-day store reopening the same index still honours dates and never expires a null.
    const weeklyAgain = new UploadStore(directory, () => now);
    assert.equal(weeklyAgain.cleanup(), 1);
    assert.equal(existsSync(fresh.path), true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('retention policy: owner unlimited, private seven days, env override', () => {
  assert.equal(uploadRetention({}, false), null);
  assert.equal(uploadRetention({}, true), DEFAULT_RETENTION_MS);
  assert.equal(uploadRetention({ TILLER_UPLOAD_RETENTION_DAYS: '30' }, true), 30 * 24 * 60 * 60_000);
  assert.equal(uploadRetention({ TILLER_UPLOAD_RETENTION_DAYS: 'unlimited' }, true), null);
  assert.equal(uploadRetention({ TILLER_UPLOAD_RETENTION_DAYS: 'garbage' }, true), DEFAULT_RETENTION_MS);
});
