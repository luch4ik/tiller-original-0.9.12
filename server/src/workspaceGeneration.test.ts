import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {UploadStore} from './uploads.js';
import {VideoJobs} from './videoJobs.js';
import {workspaceImage,workspaceVideoPoll} from './workspaceGeneration.js';
test('image route rejects other models before forwarding',async()=>{
 const uploads=new UploadStore(mkdtempSync(path.join(tmpdir(),'tiller-img-test-')));
 await assert.rejects(workspaceImage('test','seedream',uploads,'https://proxy.test'),/GPT Image 2/);
});
test('images use exact-model v1 proxy and workspace-indexed files',async()=>{
 const uploads=new UploadStore(mkdtempSync(path.join(tmpdir(),'tiller-img-test-')));
 const bytes=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(64)]);
 const fetcher=async(url:any,opts:any)=>{assert.equal(url,'https://proxy.test/v1/images/generations');assert.equal(JSON.parse(opts.body).model,'gpt-image-2');assert.equal(opts.redirect,'error');assert.equal(opts.headers.authorization,undefined);return Response.json({data:[{b64_json:bytes.toString('base64')}]});};
 const result=await workspaceImage('test',undefined,uploads,'https://proxy.test',fetcher as typeof fetch);
 assert.deepEqual(uploads.read(result.path),bytes);
});
test('video IDs persist, are scoped before upstream access, and output is indexed',async()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'tiller-video-test-'));let calls=0;
 const bytes=Buffer.concat([Buffer.alloc(4),Buffer.from('ftyp'),Buffer.alloc(64)]);
 // The proxy exposes PLURAL /v1/videos/* and expects the underscored model id;
 // its task JSON is Runway's own -- UPPERCASE status and `output` as a URL list,
 // NOT the OpenAI-style {status, data:[{b64_json}]} shape this once assumed.
 const fetcher=async(url:any,opts:any)=>{calls++;
  if(opts?.method==='POST'){
   assert.ok(String(url).endsWith('/v1/videos/generations'),String(url));
   assert.equal(JSON.parse(opts.body).model,'seedance2_5');
   return Response.json({id:'upstream-synthetic'});
  }
  assert.ok(String(url).endsWith('/v1/videos/upstream-synthetic'),String(url));
  return Response.json({status:'SUCCEEDED',output:['https://cdn.test/render.mp4']});};
 const jobs=new VideoJobs(path.join(dir,'a.json'),'https://synthetic/v1','',fetcher as typeof fetch);
 const result=await jobs.start({prompt:'test',model:'seedance2.5'});
 const foreign=new VideoJobs(path.join(dir,'b.json'),'https://synthetic/v1','',fetcher as typeof fetch);
 assert.equal((await foreign.poll(result.taskId)).status,'missing');assert.equal(calls,1);
 const restored=new VideoJobs(path.join(dir,'a.json'),'https://synthetic/v1','',fetcher as typeof fetch);
 const uploads=new UploadStore(path.join(dir,'uploads'));
 // A finished render arrives as a URL, so the poll downloads it.
 const download=async(url:any)=>{assert.equal(String(url),'https://cdn.test/render.mp4');return new Response(bytes,{status:200});};
 const done=await workspaceVideoPoll('',result.taskId,uploads,download as unknown as typeof fetch,restored);
 assert.equal(done.status,'done');assert.ok('path' in done);assert.deepEqual(uploads.read(done.path!),bytes);
 await workspaceVideoPoll('',result.taskId,uploads,download as unknown as typeof fetch,restored);assert.equal(calls,2);
});
