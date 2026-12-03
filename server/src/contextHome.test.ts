import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PersonalContextStore} from './personalContext.js';
import {contextHome} from './contextHome.js';
import type {HomeEvent} from './homeWatcher.js';

test('a future-stamped bridge event is dropped alone; a refused slice does not take the other slices with it',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-context-home-batch-'));
  try{
    const s=new PersonalContextStore(dir,'owner');
    s.configure({category:'home',sync:true,ai:false,retentionDays:7,version:1});
    const now=Date.now();
    const event=(id:number,value:boolean,ts=now):HomeEvent=>({id,ts,deviceId:'device',name:'room',code:'switch_1',value,kind:'report',physical:true,source:'lan',key:'k'+id});
    // The store rejects stamps more than five minutes ahead; before, that failed the whole batch.
    contextHome(s,[event(1,true,now+600_000),event(2,true)]);
    assert.equal(s.status().events,1);
    // 250 rows = three slices; the middle one carries a conflicting replay of row 2 and is refused as a whole.
    const rows=[...Array.from({length:100},(_,i)=>event(1000+i,true)),event(2,false),...Array.from({length:99},(_,i)=>event(1100+i,true)),...Array.from({length:50},(_,i)=>event(1200+i,true))];
    assert.throws(()=>contextHome(s,rows),/reused/);
    assert.equal(s.status().events,1+100+50);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
