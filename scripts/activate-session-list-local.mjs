// Finish the already-tested shared release after its VPS activation.
import { request, deployToken } from './away-check.mjs';
import { readlinkSync, symlinkSync, renameSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const state = '/home/example/.local/state/tiller-deploy';
const id = '1789821790775-shared-076cfb13';
const target = state + '/releases/' + id;
const previous = readlinkSync(state + '/current');
const expected = JSON.parse(readFileSync(target + '/dist/version.json')).buildId;
const env = { ...process.env, XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
let ready = false;
for (let i = 0; i < 150; i++) {
  const response = await fetch('http://127.0.0.1:4173/api/deploy/prepare', {
    method: 'POST', headers: { authorization: 'Bearer ' + deployToken(), 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000),
  });
  if (response.ok && (await response.json()).ready) { ready = true; break; }
  if (response.status !== 409) throw Error('Unexpected prepare status ' + response.status);
  await new Promise(resolve => setTimeout(resolve, 2000));
}
if (!ready) throw Error('Activation deferred: still busy');
function activate(path) {
  const next = state + '/session-list-next-' + process.pid;
  symlinkSync(path, next); renameSync(next, state + '/current');
  execFileSync('systemctl', ['--user', 'restart', 'tiller.service'], { env });
}
activate(target);
let healthy = false;
for (let i = 0; i < 30; i++) {
  try {
    const auth = await request('http://127.0.0.1:4173', '/api/session');
    const version = await request('http://127.0.0.1:4173', '/version.json');
    if (auth.authenticated && version.buildId === expected) { healthy = true; break; }
  } catch {}
  await new Promise(resolve => setTimeout(resolve, 500));
}
if (!healthy) { activate(previous); throw Error('Health failed; previous local release restored'); }
writeFileSync(state + '/previous', previous);
writeFileSync(state + '/shared-release', id);
console.log('Local authenticated release verified: ' + id);
