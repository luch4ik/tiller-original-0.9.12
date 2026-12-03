import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {privateGeneration} from './private-generation.mjs';
const cfg={url:'https://provider.test/v1',upstreamKey:'synthetic'};
test('image broker pins model and auth and returns inline data only',async()=>{
 let calls=0;
 const handler=privateGeneration(cfg,join(mkdtempSync(join(tmpdir(),'tiller-image-broker-')),'jobs.json'),async(url,opts)=>{
  calls++;assert.equal(url,cfg.url+'/images/generations');assert.equal(opts.redirect,'error');assert.equal(opts.headers.authorization,'Bearer synthetic');
  assert.deepEqual(JSON.parse(opts.body),{model:'gpt-image-2',prompt:'test',n:1,size:'1024x1024',quality:'low',output_format:'png'});
  return Response.json({data:[{b64_json:'fixture',url:'https://secret.test'}],secret:'hidden'});
 });
 assert.equal((await call(handler,'POST','/v1/images/generations',{model:'other',prompt:'test'})).status,400);
 assert.equal((await call(handler,'GET','/v1/images/generations')).status,405);
 const result=await call(handler,'POST','/v1/images/generations',{model:'gpt-image-2',prompt:'test',n:100,url:'https://evil.test'});
 assert.deepEqual(result.body,{data:[{b64_json:'fixture'}],model:'gpt-image-2'});assert.equal(calls,1);
});
async function call(handler,method,url,data){
 const req=Readable.from(data?[Buffer.from(JSON.stringify(data))]:[]);req.method=method;req.url=url;
 let status,body;const handled=await handler(req,{writeHead(s){status=s;},end(b){body=JSON.parse(b);}});return {status,body,handled};
}
test('generation broker never forwards foreign tasks, URLs or alternate models',async()=>{
 const handler=privateGeneration(cfg,join(mkdtempSync(join(tmpdir(),'tiller-gen-broker-')),'jobs.json'),async()=>{throw Error('not allowed');});
 assert.equal((await call(handler,'GET','/v1/private/generation/video/foreign')).status,404);
 assert.equal((await call(handler,'GET','/v1/models')).handled,false);
 for(const data of [{prompt:'x',model:'other'},{prompt:'x',model:'seedance2.5',image:'/owner/file'}])assert.equal((await call(handler,'POST','/v1/private/generation/video',data)).status,502);
});
test('generation broker pins model/auth and strips upstream metadata',async()=>{
 let calls=0;const handler=privateGeneration(cfg,join(mkdtempSync(join(tmpdir(),'tiller-gen-broker-')),'jobs.json'),async(url,opts)=>{
  assert.equal(opts.redirect,'error');assert.equal(opts.headers.authorization,'Bearer synthetic');calls++;
  if(opts.method==='POST'){assert.deepEqual(JSON.parse(opts.body),{prompt:'test',model:'seedance2_5',ratio:'854:480',async:true});return Response.json({id:'provider-id',secret:'hidden'});}
  // Runway's own task shape: UPPERCASE status, `output` is a URL list.
  return Response.json({status:'SUCCEEDED',output:['https://private.test/render.mp4'],secret:'hidden'});
 });
 const created=await call(handler,'POST','/v1/private/generation/video',{prompt:'test',model:'seedance2.5',arbitrary:'ignored'});
 assert.equal(created.status,200);assert.notEqual(created.body.taskId,'provider-id');
 const done=await call(handler,'GET','/v1/private/generation/video/'+created.body.taskId);
 assert.deepEqual(done.body,{status:'done',url:'https://private.test/render.mp4'});assert.equal(calls,2);
});
