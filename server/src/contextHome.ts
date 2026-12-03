import {createHash} from 'node:crypto';
import {PersonalContextStore} from './personalContext.js';
import type {HomeEvent} from './homeWatcher.js';

/** Consume only the authorized bridge feed. Never query/login to a router.
 * Names, keys, IPs and arbitrary vendor payloads never enter personal context. */
export function contextHome(store:PersonalContextStore, events:HomeEvent[]){
  const status=store.status(),grant=status.consent.home;
  if(status.paused||!grant.sync)return;
  const hash=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,32),now=Date.now();
  const rows=events.flatMap(event=>{
    if(event.kind!=='report')return [];
    let state:string|undefined;
    if(event.code.startsWith('switch')&&typeof event.value==='boolean')state=event.value?'on':'off';
    // A requested curtain command does not establish its physical position.
    // The store refuses stamps ahead of its clock: drop that event here, not the whole batch.
    if(!state||!Number.isFinite(event.ts)||event.ts>now+300000||event.ts<now-grant.retentionDays*86400000)return [];
    return [{id:hash(event.key+':'+event.id),device:'home_'+hash(event.deviceId),kind:'home.observation',at:event.ts,consentVersion:grant.version,
      values:{state,source:event.physical===true?'physical':'unknown'}}];
  });
  // One refused slice must not drop the rest; the first failure surfaces after every slice ran.
  let failure:unknown;
  for(let i=0;i<rows.length;i+=100){try{store.ingest(rows.slice(i,i+100));}catch(e){if(failure===undefined)failure=e;}}
  if(failure!==undefined)throw failure;
}
