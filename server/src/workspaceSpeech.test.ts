import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {workspaceSpeech,SpeechError} from './workspaceSpeech.js';
import {UploadStore} from './uploads.js';
test('read-aloud audio is indexed in its workspace and unreadable from another',async()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'speech-qa-'));
 try {
  const first=new UploadStore(path.join(dir,'first'));const second=new UploadStore(path.join(dir,'second'));
  const result=await workspaceSpeech('https://proxy','hello',first,async(url,options)=>{
   assert.equal(url,'https://proxy/v1/audio/speech');
   assert.deepEqual(JSON.parse(options!.body as string),{model:'sonic-2',input:'hello'});
   return new Response(Buffer.alloc(300),{headers:{'content-type':'audio/mpeg'}});
  });
  assert.equal(first.read(result.path).length,300);assert.throws(()=>second.read(result.path));assert.equal(result.model,'sonic-2');
  await assert.rejects(workspaceSpeech('https://proxy','',first));
  await assert.rejects(workspaceSpeech('https://proxy','hello',first,async()=>Response.json({error:'not audio'})),/format/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('read-aloud caps concurrency per workspace and releases failed requests',async()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'speech-limit-qa-'));
 try {
  const uploads=new UploadStore(dir);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const fetcher=async()=>{await gate;return new Response('failed',{status:503});};
  const running=[workspaceSpeech('https://proxy','a',uploads,fetcher),workspaceSpeech('https://proxy','b',uploads,fetcher)];
  try {await assert.rejects(workspaceSpeech('https://proxy','c',uploads,fetcher),(e:unknown)=>e instanceof SpeechError&&e.status===429);}
  finally {release();await Promise.allSettled(running);}
  await assert.rejects(workspaceSpeech('https://proxy','d',uploads,fetcher),/provider unavailable/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
