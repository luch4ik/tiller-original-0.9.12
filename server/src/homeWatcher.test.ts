import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const stateDir=mkdtempSync(path.join(tmpdir(),'tiller-home-watcher-'));
process.env.TILLER_STATE_DIR=stateDir;
const {startHomeWatcher}=await import('./homeWatcher.js');

test('live reports poll each second without waking the cloud poller each second', async () => {
  const originalFetch=globalThis.fetch,originalInterval=globalThis.setInterval,originalClear=globalThis.clearInterval,originalNow=Date.now;
  const urls:string[]=[];let now=originalNow(),period=0;let tick:()=>void=()=>{};
  Date.now=()=>now;
  globalThis.setInterval=((callback:()=>void,milliseconds:number)=>{tick=callback;period=milliseconds;return 1;}) as unknown as typeof setInterval;
  globalThis.clearInterval=(()=>{}) as typeof clearInterval;
  globalThis.fetch=(async(url:any)=>{urls.push(String(url));return Response.json({events:[],cursor:0});}) as typeof fetch;
  const watcher=startHomeWatcher({tuyaUrl:'http://bridge.test',broadcast:()=>{}});
  try {
    watcher.markDemand();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(period,1000);assert.equal(urls.length,1);assert.equal(new URL(urls[0]).searchParams.has('passive'),false);
    now+=1000;tick();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(urls.length,2);assert.equal(new URL(urls[1]).searchParams.get('passive'),'1');
    now+=6*60_000;tick();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(urls.length,2);
  } finally {
    watcher.stop();globalThis.fetch=originalFetch;globalThis.setInterval=originalInterval;globalThis.clearInterval=originalClear;Date.now=originalNow;
  }
});

// The consent check ran outside the poll's try on every one-second tick; a
// throw there was an unhandled rejection, which ends the helm process.
test('an unreadable consent store pauses passive mirroring instead of rejecting every tick',async()=>{
  const realInterval=globalThis.setInterval,realClear=globalThis.clearInterval,realError=console.error,realFetch=globalThis.fetch;
  const errors:string[]=[];let tick:()=>Promise<void>|void=()=>{};const rejections:unknown[]=[];
  const onRejection=(reason:unknown)=>rejections.push(reason);
  process.on('unhandledRejection',onRejection);
  console.error=(...args:unknown[])=>{errors.push(args.join(' '));};
  globalThis.setInterval=((callback:()=>void)=>{tick=callback;return 1;}) as unknown as typeof setInterval;
  globalThis.clearInterval=(()=>{}) as typeof clearInterval;
  let fetched=0;globalThis.fetch=(async()=>{fetched++;return Response.json({events:[],cursor:0});}) as typeof fetch;
  const watcher=startHomeWatcher({tuyaUrl:'http://bridge.test',broadcast:()=>{},collect:()=>{throw Error('ENOSPC: no space left on device');}});
  try{
    for(let i=0;i<3;i++){tick();await new Promise(resolve=>setImmediate(resolve));}
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.deepEqual(rejections,[]);assert.equal(fetched,0);
    assert.equal(errors.length,1);assert.match(errors[0],/consent unreadable/);
  }finally{watcher.stop();process.off('unhandledRejection',onRejection);globalThis.setInterval=realInterval;globalThis.clearInterval=realClear;console.error=realError;globalThis.fetch=realFetch;}
});

test('a failing context observer never holds back the live feed or the cursor, and logs once per state change',async()=>{
  const broadcasts:any[]=[];const errors:string[]=[];
  const realFetch=globalThis.fetch,realError=console.error,realNow=Date.now;
  let now=realNow(),fault='storage closed';
  Date.now=()=>now;
  console.error=(...args:unknown[])=>{errors.push(args.join(' '));};
  globalThis.fetch=(async(url:any)=>{
    const since=Number(new URL(String(url)).searchParams.get('since'));
    return Response.json({events:[{id:since+1,ts:now,deviceId:'d',name:'n',code:'switch_1',value:true,kind:'report',physical:true,source:'lan',key:'k'+(since+1)}],cursor:since+1});
  }) as typeof fetch;
  const watcher=startHomeWatcher({tuyaUrl:'http://bridge.test',broadcast:(method,params)=>broadcasts.push({method,params}),observe:()=>{throw Error(fault);}});
  const settle=async(count:number)=>{for(let i=0;i<200&&broadcasts.length<count;i++)await new Promise(r=>setTimeout(r,5));assert.equal(broadcasts.length,count);};
  try{
    watcher.markDemand();await settle(1);
    assert.equal(broadcasts[0].method,'tiller/home/events');assert.equal(watcher.list().cursor,1);
    now+=6*60_000;watcher.markDemand();await settle(2);
    assert.equal(errors.length,1);assert.match(errors[0],/storage closed/);
    fault='key mismatch';now+=6*60_000;watcher.markDemand();await settle(3);
    assert.equal(errors.length,2);assert.match(errors[1],/key mismatch/);
    assert.equal(watcher.list().cursor,3);assert.equal(watcher.list().events.length,3);
  }finally{watcher.stop();globalThis.fetch=realFetch;console.error=realError;Date.now=realNow;rmSync(stateDir,{recursive:true,force:true});}
});
