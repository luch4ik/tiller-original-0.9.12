import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PersonalContextStore} from './personalContext.js';
import {isolatedEndpoint} from './isolation.js';
import {contextHome} from './contextHome.js';
import {contextPrompt} from './contextPrompt.js';
test('failed persistence rolls back consent and observations in memory',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-context-disk-'));
  try {
    const s=new PersonalContextStore(dir,'owner');
    // A directory at the temporary-file path deterministically simulates a
    // failed durable write, even under privileged test runners.
    mkdirSync(path.join(dir,'records.enc.tmp'));
    assert.throws(()=>s.configure({category:'diagnostics',sync:true,ai:false,retentionDays:7,version:1}));
    assert.equal(s.status().consent.diagnostics.sync,false);
    rmSync(path.join(dir,'records.enc.tmp'),{recursive:true});
    s.configure({category:'diagnostics',sync:true,ai:false,retentionDays:7,version:1});
    mkdirSync(path.join(dir,'records.enc.tmp'));
    assert.throws(()=>s.ingest([{id:'one',device:'fixture',kind:'client.failure',at:Date.now(),consentVersion:2,values:{source:'native',fatal:1}}]));
    assert.equal(s.status().events,0);
    assert.equal(new PersonalContextStore(dir,'owner').status().events,0);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('timeline pagination handles equal timestamps; deletion fences replay',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-context-pages-'));const now=Date.now();
  try{
    const store=new PersonalContextStore(dir,'owner',()=>now);
    store.configure({category:'diagnostics',sync:true,ai:false,retentionDays:7,version:1});
    const rows=['a','b','c'].map(id=>({id,device:'test',kind:'client.failure',at:now,consentVersion:2,values:{source:'native',fatal:1}}));
    store.ingest(rows);
    const page=store.timeline({limit:2});assert.deepEqual(page.events.map(e=>e.id),['a','b']);
    assert.deepEqual(store.timeline({limit:2,cursor:page.nextCursor}).events.map(e=>e.id),['c']);
    store.remove({device:'test',id:'b'});
    assert.throws(()=>store.ingest([rows[1]]),/consent/);
    store.ingest([{...rows[1],consentVersion:3}]);
    assert.deepEqual(store.timeline({}).events.map(e=>e.id),['a','c']);
    assert.ok(isolatedEndpoint('POST','/api/context/remove'));
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('delete-all fences old replay across restart and keeps deletion metadata bounded',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-context-clear-'));let now=Date.now();
  try {
    let s=new PersonalContextStore(dir,'owner',()=>now);
    s.configure({category:'home',sync:true,ai:false,retentionDays:7,version:1});
    const row={id:'old',device:'home',kind:'home.observation',at:now,consentVersion:2,values:{state:'on',source:'unknown'}};
    s.ingest([row]);s.clear();
    s=new PersonalContextStore(dir,'owner',()=>now);
    s.configure({paused:false});s.configure({category:'home',sync:true,ai:false,retentionDays:7,version:3});
    assert.equal(s.ingest([{...row,consentVersion:4}]).accepted,0);
    now+=1000;
    assert.equal(s.ingest([{...row,id:'new',at:now,consentVersion:4}]).accepted,1);
    s.remove({id:'new',device:'home'});assert.equal(Object.keys(s.export().removed??{}).length,1);
    s.clear();assert.equal(Object.keys(s.export().removed??{}).length,0);
    assert.equal(s.export().clearedBefore,now);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('context is opt-in, schema bounded, atomic, deduplicated and encrypted',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-context-'));let now=Date.now();
  try{
    const s=new PersonalContextStore(dir,'owner',()=>now);
    const row={id:'event1',device:'browser1',kind:'client.lifecycle',at:now,consentVersion:2,values:{state:'visible',platform:'web'}};
    assert.throws(()=>s.ingest([row]),/consent/);
    s.configure({category:'diagnostics',sync:true,ai:false,retentionDays:1,version:1});
    assert.deepEqual(s.ingest([row]),{accepted:1,duplicates:0});
    assert.deepEqual(s.ingest([row]),{accepted:0,duplicates:1});
    assert.throws(()=>s.ingest([{...row,id:'event2'}, {...row,values:{...row.values,title:'secret'}}]),/values/);
    assert.equal(s.status().events,1);
    assert.throws(()=>s.ingest([{...row,workspace:'gf'}]),/fields/);
    assert.throws(()=>s.ingest([{...row,values:{state:'hidden',platform:'web'}}]),/reused/);
    assert.throws(()=>s.configure({category:'health',sync:true,ai:true,retentionDays:1,version:1}),/Health/);
    const saved=readFileSync(path.join(dir,'records.enc'));
    assert.equal(saved.includes(Buffer.from('browser1')),false);
    assert.equal(statSync(path.join(dir,'key')).mode&0o777,0o600);
    assert.equal(new PersonalContextStore(dir,'owner',()=>now).status().events,1);
    assert.throws(()=>new PersonalContextStore(dir,'gf'));
    now+=86400001;assert.equal(s.export().events.length,0);
    s.clear();assert.equal(s.status().paused,true);
    s.configure({paused:false});assert.throws(()=>s.ingest([{...row,at:now}]),/consent/);
    writeFileSync(path.join(dir,'records.enc'),'corrupt');
    assert.throws(()=>new PersonalContextStore(dir,'owner'));
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('timeline is bounded and AI access is checked on every retrieval',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-context-timeline-'));const now=Date.now();
  try{
    const s=new PersonalContextStore(dir,'private',()=>now);
    s.configure({category:'diagnostics',sync:true,ai:false,retentionDays:7,version:1});
    s.ingest([{id:'one',device:'android',kind:'collector.heartbeat',at:now,consentVersion:2,values:{platform:'android',queued:0,dropped:0}}]);
    assert.equal(s.timeline({}).events.length,1);
    assert.equal(s.timeline({},true).events.length,0);
    s.configure({category:'diagnostics',sync:true,ai:true,retentionDays:7,version:2});
    assert.equal(s.timeline({},true).events[0].id,'one');
    assert.equal(contextPrompt(s,'hello'),undefined);
    assert.equal(contextPrompt(s,'/contextual'),undefined);
    assert.ok(contextPrompt(s,'/context diagnostics explain')?.includes('"id":"one"'));
    assert.ok(!contextPrompt(s,'/context location')?.includes('"id":"one"'));
    s.configure({paused:true});assert.equal(s.timeline({},true).events.length,0);
    s.configure({paused:false});
    s.configure({category:'diagnostics',sync:true,ai:false,retentionDays:7,version:3});
    assert.equal(s.timeline({},true).events.length,0);
    assert.throws(()=>s.timeline({limit:101}),/bounds/);
    assert.throws(()=>s.timeline({workspace:'owner'}),/query/);
    assert.ok(isolatedEndpoint('POST','/api/context/timeline'));
    assert.ok(isolatedEndpoint('POST','/api/context/retrieve'));
    s.clear();assert.equal(s.timeline({}).events.length,0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('home integration is opt-in, strips identifiers and deduplicates replay',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-context-home-'));
  try{
    const s=new PersonalContextStore(dir,'owner');
    const row={id:1,ts:Date.now(),deviceId:'private-device',name:'private-room',code:'switch_1',value:true,kind:'report' as const,physical:true,source:'lan',key:'vendor-key'};
    contextHome(s,[row]);assert.equal(s.status().events,0);
    s.configure({category:'home',sync:true,ai:false,retentionDays:7,version:1});
    contextHome(s,[row]);contextHome(s,[row]);
    assert.equal(s.status().events,1);
    s.configure({category:'home',sync:true,ai:false,retentionDays:14,version:2});
    contextHome(s,[row]);assert.equal(s.status().events,1);
    const exported=JSON.stringify(s.export());
    for(const secret of ['private-device','private-room','vendor-key'])assert.ok(!exported.includes(secret));
    assert.equal(s.timeline({}).events[0].values.state,'on');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('context endpoints have workspace feature parity without wildcard access',()=>{
  assert.ok(isolatedEndpoint('GET','/api/context/status'));
  assert.ok(isolatedEndpoint('POST','/api/context/events'));
  assert.ok(isolatedEndpoint('POST','/api/context/delete'));
  assert.equal(isolatedEndpoint('POST','/api/context/arbitrary'),false);
});
test('ingestion is rate bounded and consent changes invalidate queued observations',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-context-rate-'));let now=Date.now();
  try{
    const s=new PersonalContextStore(dir,'owner',()=>now);
    s.configure({category:'diagnostics',sync:true,ai:false,retentionDays:7,version:1});
    const row={id:'one',device:'browser',kind:'client.lifecycle',at:now,consentVersion:2,values:{state:'visible',platform:'web'}};
    for(let i=0;i<60;i++)s.ingest([row]);
    assert.throws(()=>s.ingest([row]),/rate/);
    now+=60001;assert.equal(s.ingest([row]).duplicates,1);
    s.configure({category:'diagnostics',sync:false,ai:false,retentionDays:7,version:2});
    assert.throws(()=>s.ingest([row]),/consent/);
    assert.throws(()=>s.configure({category:'diagnostics',sync:true,ai:false,retentionDays:7,version:2}),/refresh/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
