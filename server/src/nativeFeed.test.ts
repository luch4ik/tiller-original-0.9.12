import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { NATIVE_CHANNELS, NATIVE_FILES, isNativeApkPath } from './nativeFeed.js';

/** The guard in index.ts decodes and normalises before asking; mirror that here. */
const guarded = (raw: string) => isNativeApkPath(path.posix.normalize(decodeURIComponent(raw)));

test('both channel APKs sit behind the auth guard, however the path is spelled', () => {
  for (const raw of [
    '/tiller-native.apk', '/tiller-native-auto.apk',
    '/TILLER-NATIVE-AUTO.APK', '/tiller-native-auto%2Eapk', '//tiller-native-auto.apk',
    '/assets/../tiller-native-auto.apk', '/./tiller-native.apk',
  ]) assert.equal(guarded(raw), true, raw);
});

test('manifests and unrelated files stay public', () => {
  for (const raw of ['/tiller-native.json', '/tiller-native-auto.json', '/index.html', '/tiller-native.apk.tmp', '/x/tiller-native.apk'])
    assert.equal(guarded(raw), false, raw);
});

test('the auto channel never shares a file with the phone channel', () => {
  assert.equal(new Set(NATIVE_FILES).size, NATIVE_FILES.length);
  assert.deepEqual(NATIVE_CHANNELS.phone, { apk: 'tiller-native.apk', manifest: 'tiller-native.json' });
  assert.deepEqual(NATIVE_CHANNELS.auto, { apk: 'tiller-native-auto.apk', manifest: 'tiller-native-auto.json' });
});
