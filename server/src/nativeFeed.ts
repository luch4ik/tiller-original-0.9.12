/**
 * Published native Android files. scripts/publish-native.sh writes one pair per
 * channel into the release's dist/ and deploy-shared.mjs carries every pair
 * forward unchanged:
 *
 * - `phone`: the plain build every ordinary install polls (and every client
 *   older than the channel split, whatever it was built as).
 * - `auto`: the Android Auto build (projection SDK, `-PtillerAndroidAuto=true`).
 *   Only an install that is itself an Android Auto build polls this pair, so a
 *   plain build can never be offered to it and drop Android Auto
 *   (docs/ops/ANDROID-AUTO.md).
 */
export const NATIVE_CHANNELS = {
  phone: { apk: 'tiller-native.apk', manifest: 'tiller-native.json' },
  auto: { apk: 'tiller-native-auto.apk', manifest: 'tiller-native-auto.json' },
} as const;

export type NativeChannel = keyof typeof NATIVE_CHANNELS;

/** Every published file name, for release tooling that copies or excludes them. */
export const NATIVE_FILES: readonly string[] = Object.values(NATIVE_CHANNELS).flatMap(pair => [pair.apk, pair.manifest]);

/**
 * True when a decoded, normalised request path names a published APK. Compared
 * case-insensitively, as the guard always was, so no spelling of the path can
 * reach the static handler without the auth check.
 */
export function isNativeApkPath(decodedPath: string): boolean {
  const lower = decodedPath.toLowerCase();
  return Object.values(NATIVE_CHANNELS).some(pair => lower === '/' + pair.apk);
}
