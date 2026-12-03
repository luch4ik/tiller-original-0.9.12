import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {privateSpeech} from './private-speech.mjs';
async function call(body,fetcher) {
 const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.url='/v1/audio/speech';req.method='POST';
 let status;let result;
 await privateSpeech({url:'https://proxy/v1',upstreamKey:'fixture'},fetcher)(req,{writeHead(s){status=s;},end(b){result=b;}});
 return {status,result};
}
test('workspace speech forwards only bounded text and the pinned model',async()=>{
 const r=await call({model:'sonic-2',input:'שלום hello привет',url:'http://owner/',secret:'no'},async(url,options)=>{
  assert.equal(url,'https://proxy/v1/audio/speech');assert.equal(options.redirect,'error');
  assert.deepEqual(JSON.parse(options.body),{model:'sonic-2',input:'שלום hello привет'});
  return new Response(Buffer.alloc(250),{headers:{'content-type':'audio/mpeg'}});
 });assert.equal(r.status,200);assert.equal(r.result.length,250);
});
test('workspace speech rejects unapproved model, voice, empty or oversized text',async()=>{
 for(const body of [{model:'other',input:'a'},{model:'sonic-2',input:'a',voice:'custom'},{model:'sonic-2',input:''},{model:'sonic-2',input:'a'.repeat(3001)}])
  assert.equal((await call(body,async()=>{throw Error('must not forward');})).status,400);
});
test('workspace speech rejects provider errors and non-audio responses',async()=>{
 for(const response of [new Response('private upstream detail',{status:500}),Response.json({secret:'never publish'})]) {
  const r=await call({model:'sonic-2',input:'hello'},async()=>response);assert.equal(r.status,502);assert.equal(String(r.result).includes('secret'),false);
 }
});
