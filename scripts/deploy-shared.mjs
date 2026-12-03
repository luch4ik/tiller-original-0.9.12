/** Build once, publish the same web/server artifact to owner and private workspaces.
 * Native artifacts are carried forward unchanged. No Gradle/Xcode invocation.
 *
 * Exit codes: 0 every host serves the release; 3 the release is staged (and
 * the VPS may already serve it) but the laptop activation was deferred by
 * active work, so rerun with TILLER_STAGED_RELEASE=<id> (autodeploy-shared.mjs
 * does this from <state>/staged-pending.json); anything else is a failure.
 */
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, existsSync, copyFileSync, symlinkSync, renameSync, readlinkSync, writeFileSync, readdirSync, rmSync} from 'node:fs';
import {join, resolve, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {deployToken, request} from './away-check.mjs';
import {RELEASE_TREES, RELEASE_ROOT_FILES, RELEASE_COPIES, RSYNC_EXCLUDES, NATIVE_FILES, sourceFingerprint, releaseProvenance} from './release-manifest.mjs';
const root = resolve(import.meta.dirname, '..');
const state = join(process.env.HOME, '.local/state/tiller-deploy');
const reuse = process.env.TILLER_STAGED_RELEASE;
if (reuse && !/^\d+-shared-[a-f0-9]{8}$/.test(reuse)) throw Error('Invalid staged release id');
const id = reuse || Date.now() + '-shared-' + randomUUID().slice(0,8);
const release = join(state, 'releases', id);
if (reuse && !existsSync(join(release,'dist/version.json'))) throw Error('Staged release '+id+' is not present locally; build a fresh one');
const remoteBase = '/opt/tiller-releases';
const remote = remoteBase + '/' + id;
const registry = JSON.parse(readFileSync(join(root,'docs/ops/workspaces.json')));
const sshOptions = ['-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ControlMaster=no','-o','ControlPath=none'];
const env = {...process.env, XDG_RUNTIME_DIR:'/run/user/1000', DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/1000/bus'};
const run = (cmd,args,cwd=root,extraEnv={}) => execFileSync(cmd,args,{cwd,env:{...env,...extraEnv},stdio:'inherit',timeout:1200000});
const ssh = command => run('ssh',[...sshOptions,registry.host,command]);
const sshRead = command => execFileSync('ssh',[...sshOptions,registry.host,command],{cwd:root,env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:60000}).trim();
const writeJson = (file,body) => { const next = file+'.next-'+process.pid; writeFileSync(next,JSON.stringify(body,null,2)+'\n'); renameSync(next,file); };
const DEFERRED = 3;
// Persisted across attempts: the staged id to retry, and the last VPS activation.
const stagedPending = join(state,'staged-pending.json');
const vpsActivated = join(state,'vps-activated.json');
mkdirSync(release,{recursive:true});
if (!reuse) {
// Provenance of exactly what is copied next; the build writes it into dist/version.json.
const provenance = releaseProvenance(root);
run('rsync',['-a',...RSYNC_EXCLUDES.map(p=>'--exclude='+p),...RELEASE_TREES,...RELEASE_ROOT_FILES,release+'/']);
for (const relative of RELEASE_COPIES) {
  const destination=join(release,relative);
  mkdirSync(dirname(destination),{recursive:true});
  copyFileSync(join(root,relative),destination);
}
run('npm',['ci','--no-audit','--no-fund'],release);
run('npm',['run','typecheck'],release);
run('npm',['test'],release);
run('node',['--test','docs/ops/private-audio.test.mjs','docs/ops/private-music.test.mjs','docs/ops/private-realtime.test.mjs'],release);
run('npm',['run','build'],release,{TILLER_GIT_SHA:provenance.gitSha??'',TILLER_GIT_DIRTY:provenance.dirty===null?'':provenance.dirty?'1':'0',TILLER_SOURCE_FINGERPRINT:provenance.sourceFingerprint});
run('node',['--test','docs/ops/private-speech.test.mjs','docs/ops/private-push.test.mjs'],release);
run('node',['--test','docs/ops/private-code.test.mjs','docs/ops/private-generation.test.mjs'],release);
run('node',['--test','docs/ops/shared-devices.test.mjs'],release);
// Existing installed-app updates stay byte-for-byte unchanged.
for (const name of NATIVE_FILES) {
  const old = join(state,'current/dist',name);
  if (existsSync(old)) copyFileSync(old,join(release,'dist',name));
}
}
// Activation-only retry does not rebuild or change the tested app artifact.
// Safe while another native build holds the activation lock: this creates
// only a unique, fully tested artifact, with no live symlink/service changes.
if (process.argv.includes('--stage-only')) {
  console.log('STAGED '+id+'; activate under the deployment lock with TILLER_STAGED_RELEASE='+id);
  process.exit(0);
}
// Reused/rebuilt stages may contain old public native files. Under the caller's
// deployment lock, carry forward the live publication immediately before sync.
for (const name of NATIVE_FILES) {
  const currentNative=join(state,'current/dist',name);
  if(existsSync(currentNative))copyFileSync(currentNative,join(release,'dist',name));
}
copyFileSync(join(root,'scripts/activate-shared.py'),join(release,'scripts/activate-shared.py'));
run('python3',['scripts/test-activate-shared.py']);
run('python3',['scripts/test-workspace-create.py']);
copyFileSync(join(root,'scripts/workspace-create.py'),join(release,'scripts/workspace-create.py'));
// The source can be owner-only locally; shared executable CODE must be readable
// by private service users. No workspace data or credentials enter the release.
run('chmod',['-R','a+rX',release]);
// Root runs every release, so a release must belong to root: rsync -a used to keep
// the laptop uid, leaving all of /opt/tiller-releases writable by the VPS account
// with that uid (nvx). Files unchanged since the live release (nearly all of the
// ~0.8 GB node_modules) become hard links into it instead of fresh copies. Releases
// are immutable (nothing edits a file in place; rsync and publish-native.sh replace
// by rename), so sharing inodes is safe. --checksum decides "unchanged" because
// npm ci stamps new mtimes on identical files, and times are not preserved because
// a preserved mtime is an attribute a hard link would also have to match.
const [remoteUid='', remoteLive=''] = sshRead('id -u; readlink -f '+remoteBase+'/current || true').split('\n');
const linkDest = /^\/opt\/tiller-releases\/\d+-[a-z][a-z0-9-]*-[a-f0-9]{8}$/.test(remoteLive) && remoteLive !== remote ? remoteLive : null;
if (remoteUid !== '0') console.warn('VPS login is uid '+remoteUid+', not root: the release keeps the uploader as owner.');
ssh('mkdir -p '+remote);
run('rsync',['-a','--no-times','--checksum',...(remoteUid==='0'?['--chown=root:root']:[]),...(linkDest?['--link-dest='+linkDest]:[]),
  '-e','ssh '+sshOptions.join(' '),release+'/',registry.host+':'+remote+'/']);
const version = JSON.parse(readFileSync(join(release,'dist/version.json')));
const buildId = version.buildId;
// The tested artifact is now staged on both hosts. Record it so a deferred or
// failed activation is retried with the SAME id: a fresh build would mint a new
// build id and restart every VPS service again (AUDIT-2026-09-20 §2).
// The release's own fingerprint (version.json since 2026-10-06): a retry must match what was built, not today's tree.
writeJson(stagedPending,{id,buildId,at:Date.now(),fingerprint:version.sourceFingerprint||sourceFingerprint(root)});
function defer(reason) {
  console.log('DEFERRED '+id+': '+reason+'. Rerun with TILLER_STAGED_RELEASE='+id+' when idle; nothing else changes until then.');
  process.exit(DEFERRED);
}
// Local entry must also be idle before any workspace is switched — but the laptop
// helm is optional since 2026-09-24: Caddy serves tiller.legacy.example.invalid from the VPS
// (127.0.0.1:8655) and the laptop runs as a client. While retired, this probe used
// to throw ECONNREFUSED here, before the VPS leg ever ran, so nothing deployed;
// now a missing laptop helm skips the local leg instead of failing the release.
const status = await request('http://127.0.0.1:4173','/api/deploy/status',undefined,deployToken()).catch(() => null);
const laptopUp = status !== null;
if (!laptopUp) console.log('Laptop helm is not running (retired); deploying to the VPS only.');
else if (['activeTurns','staleTurns','approvals','clarifies','pending','draining'].some(key=>status[key])) defer('local active work; no host was switched');
// Activate the VPS once per build: a retry finds its current release already
// serving this build id and leaves the services alone.
let remoteBuildId = null;
try { remoteBuildId = JSON.parse(sshRead('cat '+remoteBase+'/current/dist/version.json')).buildId; } catch { remoteBuildId = null; }
if (remoteBuildId === buildId) {
  console.log('VPS already serves build '+buildId+'; remote activation skipped.');
} else {
  // VPS release pruning is the owner's call: off unless TILLER_PRUNE_RELEASES=1 is set here.
  ssh('flock -n '+remoteBase+'/deploy.lock '+(process.env.TILLER_PRUNE_RELEASES==='1'?'env TILLER_PRUNE_RELEASES=1 ':'')+'python3 '+remote+'/scripts/activate-shared.py '+remote);
  writeJson(vpsActivated,{id,buildId,at:Date.now()});
}
// Read both symlinks regardless: the retention pass below keeps the live release
// and the one before it, and must not depend on which leg ran.
const current = join(state,'current');
const previous = readlinkSync(current);
if (!laptopUp) {
  // The VPS already serves the new build; there is no local entry to switch.
  rmSync(stagedPending,{force:true});
  writeFileSync(join(state,'shared-release'),id);
  console.log('DEPLOYED shared release '+id+' to the VPS; laptop leg skipped (helm retired).');
} else {
const prepared = await request('http://127.0.0.1:4173','/api/deploy/prepare',{},deployToken());
if (!prepared.ready) defer('VPS is updated; local activation deferred by active work');
function activate(target) {
  const next = join(state,'shared-next-'+process.pid);
  symlinkSync(target,next); renameSync(next,current);
  run('systemctl',['--user','restart','tiller.service']);
}
try {
  activate(release);
  let ready = false;
  for (let attempt=0;attempt<30;attempt++) {
    try {
      const auth = await request('http://127.0.0.1:4173','/api/session');
      const version = await request('http://127.0.0.1:4173','/version.json');
      ready = auth.authenticated && version.buildId === buildId;
    } catch {}
    if (ready) break;
    await new Promise(resolve=>setTimeout(resolve,500));
  }
  if (!ready) throw Error('Local health check failed');
} catch (error) {
  activate(previous);
  throw Error('VPS is updated; local release rolled back (staged id kept for retry): '+error.message);
}
rmSync(stagedPending,{force:true});
writeFileSync(join(state,'previous'),previous);
writeFileSync(join(state,'shared-release'),id);
console.log('DEPLOYED shared release '+id+'; native builds untouched.');
}

// Retention: each release carries ~0.8 GB of node_modules and the timer cuts one every settle.
// Keep the live one, the one before it, and the three newest; drop the rest. Never fail a deploy over it.
try {
  const dir = join(state,'releases');
  const keep = new Set([id, release, previous, current].map(p => p && p.split('/').pop()).filter(Boolean));
  const ids = readdirSync(dir).filter(n => /^\d+-shared-[a-f0-9]{8}$/.test(n)).sort().reverse();
  ids.slice(0,3).forEach(n => keep.add(n));
  for (const n of ids) if (!keep.has(n)) { rmSync(join(dir,n),{recursive:true,force:true}); console.log('pruned release '+n); }
} catch (error) { console.warn('release retention skipped: '+error.message); }
