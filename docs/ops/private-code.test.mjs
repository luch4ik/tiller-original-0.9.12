import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {privateCode} from './private-code.mjs';
test('code broker has exact method and command bounds',async()=>{
 const handler=privateCode('/nonexistent/synthetic.sock');
 for(const [method,url,body,expected] of [['GET','/v1/private/code',{},405],['POST','/v1/private/code',{command:''},400],['POST','/v1/private/code',{command:'x'.repeat(12001)},400]]){
  const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.method=method;req.url=url;
  let status;await handler(req,{writeHead(s){status=s;},end(){}});assert.equal(status,expected);
 }
 const req=Readable.from([]);req.url='/v1/private/code/extra';assert.equal(await handler(req,{}),false);
});
test('job polls remain responsive while a foreground command runs',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'tiller-code-test-'));const socket=join(dir,'code.sock');
 let release, started;const ready=new Promise(r=>started=r);
 const server=http.createServer(async(req,res)=>{
  let text='';for await(const chunk of req)text+=chunk;
  const body=JSON.parse(text);
  if(body.action==='run'){started();await new Promise(r=>release=r);}
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({status:body.action==='poll'?'running':'exited'}));
 });
 await new Promise(r=>server.listen(socket,r));const handler=privateCode(socket);
 const call=async body=>{const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.method='POST';req.url='/v1/private/code';let status,result;await handler(req,{writeHead(s){status=s},end(b){result=JSON.parse(b)}});return {status,result};};
 try{
  const foreground=call({command:'true'});await ready;
  assert.equal((await call({action:'poll',session_id:'proc_'+'a'.repeat(32)})).result.status,'running');
  assert.equal((await call({command:'true'})).status,429);
  assert.equal((await call({action:'cancel',session_id:'../../bad'})).status,400);
  release();assert.equal((await foreground).status,200);
 }finally{release?.();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});
