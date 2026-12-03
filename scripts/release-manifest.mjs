/** Single source of truth for what a shared web/server release ships.
 *
 * deploy-shared.mjs COPIES these inputs into a release; autodeploy-shared.mjs
 * FINGERPRINTS the same inputs (plus the gating tooling) to decide when to
 * publish. Before this file the two lists had drifted (AUDIT-2026-09-20 §16):
 * shipped files nobody watched, and watched churn nobody shipped.
 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {join} from 'node:path';

/** Published native app files, one APK + manifest pair per channel (phone, Android
 * Auto; server/src/nativeFeed.ts). scripts/publish-native.sh writes them into the
 * live release's dist/; a web release carries every pair forward unchanged and
 * none of them is source. */
export const NATIVE_FILES = ['tiller-native.apk', 'tiller-native.json', 'tiller-native-auto.apk', 'tiller-native-auto.json'];
/** Trees rsynced whole (minus SYNC_EXCLUDES). */
export const RELEASE_TREES = ['server', 'web'];
/** Root files rsynced next to them. */
export const RELEASE_ROOT_FILES = ['package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts'];
/** Individual files copied at their own relative path. */
export const RELEASE_COPIES = [
  'integrations/hermes/tiller-automations/plugin.yaml',
  'integrations/hermes/tiller-automations/__init__.py',
  'scripts/install-automation-plugin.py',
  // Shader parity tests read the canonical Kotlin sources, even for web-only
  // releases. Carrying the sources does not build or publish a native app.
  'tools/genfx/extract.mjs',
  ...['GenShaders', 'OrbShader', 'BackdropShader'].map(name => 'mobile/composeApp/src/commonMain/kotlin/online/luchik/helm/ui/fx/' + name + '.kt'),
  // Shared runtime: launcher, broker, device/audio/music/realtime/speech/push lanes and their tests.
  'docs/ops/workspaces.json', 'docs/ops/private-launch.mjs', 'docs/ops/model-broker.mjs',
  'docs/ops/shared-devices.mjs', 'docs/ops/shared-devices.test.mjs',
  'docs/ops/private-audio.mjs', 'docs/ops/private-audio.test.mjs',
  'docs/ops/private-music.mjs', 'docs/ops/private-music.test.mjs', 'docs/ops/music-recognize.py',
  'docs/ops/private-realtime.mjs', 'docs/ops/private-realtime.test.mjs',
  'docs/ops/private-tools.py', 'docs/ops/private-web.mjs', 'docs/ops/private-web-worker.py', 'docs/ops/webchain.py',
  'docs/ops/private-speech.mjs', 'docs/ops/private-speech.test.mjs',
  'docs/ops/private-push.mjs', 'docs/ops/private-push.test.mjs',
  // Private code jail: executed by the VPS, so a fix here must republish.
  'docs/ops/workspace-code.py', 'docs/ops/workspace-jobs.py',
  'docs/ops/private-code.mjs', 'docs/ops/private-code.test.mjs',
  'docs/ops/private-generation.mjs', 'docs/ops/private-generation.test.mjs',
  'scripts/provision-workspace-code.py',
  // VPS activation and provisioning run from the release itself.
  'scripts/activate-shared.py', 'scripts/workspace-create.py',
];
/** Everything that ends up inside a release. */
export const RELEASE_INPUTS = [...RELEASE_TREES, ...RELEASE_ROOT_FILES, ...RELEASE_COPIES];
/** Not shipped, but they gate a release, so a change must republish too. */
export const RELEASE_TOOLING = ['scripts/deploy-shared.mjs', 'scripts/release-manifest.mjs', 'scripts/test-activate-shared.py', 'scripts/test-workspace-create.py'];
/** Directory names never copied nor hashed. */
export const SYNC_EXCLUDES = ['node_modules', '__pycache__', '.git'];
/** rsync --exclude list for the release copy: the names above plus QC output
 * anchored at the transfer root (deploy-shared runs rsync from the repo root). */
export const RSYNC_EXCLUDES = [...SYNC_EXCLUDES, '/web/artifacts'];
/** .gitignore-style paths under the shipped trees that are QC/publication
 * churn, not source: touching them must not trigger a rebuild. `**` spans
 * directories, `*` one segment, a trailing `/` matches the whole subtree. */
export const FINGERPRINT_EXCLUDES = [
  'web/artifacts/',
  ...NATIVE_FILES.map(name => 'web/public/' + name),
  '**/out/',
  'web/public/**/*.png', 'web/public/**/*.mp4',
];

function toRegExp(pattern) {
  const directory = pattern.endsWith('/');
  const body = (directory ? pattern.slice(0, -1) : pattern)
    .split('**/').map(part => part.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('(?:.*/)?');
  return new RegExp('^' + body + (directory ? '(?:/.*)?' : '') + '$');
}
const EXCLUDED = FINGERPRINT_EXCLUDES.map(toRegExp);
/** True when a root-relative path is excluded from the fingerprint. */
export function excluded(relative) { return EXCLUDED.some(re => re.test(relative)); }

/** Stable content hash of everything a release ships or is gated by. */
export function sourceFingerprint(root) {
  const hash = createHash('sha256');
  const visit = relative => {
    if (excluded(relative)) return;
    const absolute = join(root, relative);
    const info = statSync(absolute); // a listed input that is missing must fail loudly
    if (info.isDirectory()) {
      for (const entry of readdirSync(absolute, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
        if (SYNC_EXCLUDES.includes(entry.name)) continue;
        visit(relative + '/' + entry.name);
      }
    } else if (info.isFile()) { hash.update(relative); hash.update(readFileSync(absolute)); }
  };
  for (const input of [...RELEASE_INPUTS, ...RELEASE_TOOLING]) visit(input);
  return hash.digest('hex');
}

/** Where a release comes from, written into dist/version.json by the build:
 * the commit, whether anything that ships or gates a release differed from it
 * (untracked files included: the release copy takes them), and the content
 * fingerprint above. The git fields are null outside a git checkout. */
export function releaseProvenance(root) {
  const git = args => {
    try { return execFileSync('git', ['-C', root, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim(); }
    catch { return null; }
  };
  const top = git(['rev-parse', '--show-toplevel']);
  const gitSha = top !== null && realpathSync(top) === realpathSync(root) ? git(['rev-parse', 'HEAD']) : null;
  const status = gitSha ? git(['status', '--porcelain', '--untracked-files=all', '--', ...RELEASE_INPUTS, ...RELEASE_TOOLING]) : null;
  return {gitSha, dirty: status === null ? null : status !== '', sourceFingerprint: sourceFingerprint(root)};
}
