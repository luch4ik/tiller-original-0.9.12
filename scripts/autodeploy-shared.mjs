/** Stable-source watcher. Uses only the tested shared web/server publisher. */
import {readFileSync,existsSync,mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {sourceFingerprint} from './release-manifest.mjs';
const root=resolve(import.meta.dirname,'..');
const state=join(process.env.HOME,'.local/state/tiller-deploy');
mkdirSync(state,{recursive:true});
const record=join(state,'shared-auto-status.json');
const previous=existsSync(record)?JSON.parse(readFileSync(record)):{};
// One manifest for what ships and what is watched (scripts/release-manifest.mjs).
const fingerprint=sourceFingerprint(root), now=Date.now();
const DEFERRED=3; // deploy-shared.mjs: staged, laptop activation deferred by active work
function save(body) {
  const next=record+'.next';writeFileSync(next,JSON.stringify({...previous,...body,checkedAt:now},null,2));renameSync(next,record);
}
if(previous.observed!==fingerprint){save({observed:fingerprint,stableSince:now,status:'waiting-for-stable-source'});}
else if(previous.deployed===fingerprint){save({status:'up-to-date'});}
else if(now-previous.stableSince<120000){save({status:'waiting-for-stable-source'});}
else if(now-(previous.attemptedAt||0)<900000){save({status:'retry-cooldown'});}
else {
  // A release already staged for THIS source (deferred or rolled back last time)
  // is re-activated by id. Building again would mint a new build id and restart
  // every VPS service once more per 15-minute retry (AUDIT-2026-09-20 §2).
  let staged=null;
  try{staged=JSON.parse(readFileSync(join(state,'staged-pending.json')));}catch{}
  const reuse=staged&&staged.fingerprint===fingerprint&&/^\d+-shared-[a-f0-9]{8}$/.test(staged.id)
    &&existsSync(join(state,'releases',staged.id,'dist/version.json'))?staged.id:null;
  save({status:reuse?'activating-staged-release':'checking-and-publishing',attemptedAt:now,stagedRelease:reuse});
  const result=spawnSync(process.execPath,['scripts/deploy-shared.mjs'],
    {cwd:root,env:{...process.env,...(reuse?{TILLER_STAGED_RELEASE:reuse}:{})},stdio:'inherit',timeout:1500000});
  const status=result.status===0?'deployed':result.status===DEFERRED?'deferred-staged':'failed';
  save({status,attemptedAt:now,...(result.status===0?{deployed:fingerprint}:{}),exitCode:result.status,stagedRelease:reuse});
  // A deferral is the owner being busy, not a broken publisher: only real failures mark the unit failed.
  if(result.status!==0&&result.status!==DEFERRED)process.exitCode=1;
}
