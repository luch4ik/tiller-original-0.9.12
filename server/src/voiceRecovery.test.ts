import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import express from 'express';
import type {AddressInfo} from 'node:net';
import {VoiceJournal} from './voiceJournal.js';
import {registerRealtime} from './realtime.js';
test('restart permits idempotent receipt recovery but never revives workspace execution',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-receipt-'));
  const journal=new VoiceJournal(dir),token='a'.repeat(64);journal.create(token,'hermes-mine');
  const app=express();app.use(express.json());
  registerRealtime(app,(req,res,next)=>{if(req.headers.authorization==='Bearer fixture')next();else res.sendStatus(401);},
    {base:'https://invalid.example',key:'',models:[]},fetch,
    {bind:async id=>{if(id!=='hermes-mine')throw Error();return id;},turn:async()=>{throw Error('must not execute');}},journal);
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const post=(route:string,body:any)=>fetch(base+'/api/realtime/'+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  try {
    const entry={id:'caption',role:'user',text:'hello'};
    assert.equal((await post('transcript',{callToken:token,...entry})).status,204);
    assert.equal((await post('end',{callToken:token,exchanges:[entry]})).status,200);
    assert.equal((await post('end',{callToken:token,exchanges:[entry]})).status,200);
    assert.equal((await post('workspace-turn',{callToken:token,callId:'x',text:'run'})).status,401);
    assert.equal((await post('transcript',{callToken:'b'.repeat(64),...entry})).status,401);
    assert.equal(journal.history('hermes-mine')[0].exchanges.length,1);
    assert.equal((await fetch(base+'/api/realtime/history?threadId=hermes-mine')).status,401);
    const headers={authorization:'Bearer fixture'};
    assert.equal((await fetch(base+'/api/realtime/history?threadId=hermes-other',{headers})).status,404);
    const list=await (await fetch(base+'/api/realtime/history?threadId=hermes-mine',{headers})).json();
    assert.equal(list.calls[0].count,1);assert.equal(list.calls[0].exchanges,undefined);
    const detail=await (await fetch(base+'/api/realtime/history?threadId=hermes-mine&id='+list.calls[0].id,{headers})).json();
    assert.equal(detail.call.exchanges[0].text,'hello');
    const download=await fetch(base+'/api/realtime/history?threadId=hermes-mine&id='+list.calls[0].id+'&export=1',{headers});
    assert.match(download.headers.get('content-disposition')??'',/^attachment;/);
    assert.equal((await download.json()).call.exchanges[0].text,'hello');
    assert.equal((await fetch(base+'/api/realtime/history?threadId=hermes-other&id='+list.calls[0].id+'&export=1',{headers})).status,404);
    assert.equal((await fetch(base+'/api/realtime/history?threadId=hermes-mine&after=invalid',{headers})).status,400);
  } finally {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});}
});
test('End on a receipt recovered after a restart still files the direct exchanges into the thread, once',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-receipt-'));
  const journal=new VoiceJournal(dir),token='c'.repeat(64);journal.create(token,'hermes-mine');
  journal.append(token,{id:'q',role:'user',text:'how are you'});journal.append(token,{id:'a',role:'assistant',text:'Fine, thanks.'});
  const notes:string[]=[];
  const app=express();app.use(express.json());
  registerRealtime(app,(_req,_res,next)=>next(),{base:'https://invalid.example',key:'',models:[]},fetch,
    {bind:async id=>String(id),turn:async()=>{throw Error('must not execute');},note:async(_id,text)=>{notes.push(text);}},journal);
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const post=(route:string,body:any)=>fetch(base+'/api/realtime/'+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  try {
    assert.equal((await post('end',{callToken:token})).status,200);
    for(let i=0;i<50&&!notes.length;i++) await new Promise(r=>setTimeout(r,5));
    assert.equal(notes.length,1);assert.match(notes[0],/User: how are you\nTiller \(voice\): Fine, thanks\./);
    assert.equal(journal.read(token)?.ended,true);
    assert.equal((await post('end',{callToken:token})).status,200);
    await new Promise(r=>setTimeout(r,20));
    assert.equal(notes.length,1);
  } finally {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});}
});
