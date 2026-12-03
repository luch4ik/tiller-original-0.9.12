import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {privateAudio} from './private-audio.mjs';
async function call(model, text='שלום hello привет') {
  const form=new FormData(); form.append('model',model); form.append('file',new Blob(['sample']), 'mic.m4a');
  form.append('url', 'http://owner-secret/');
  const upload=new Request('https://example.com',{method:'POST',body:form});
  const req=Readable.from([Buffer.from(await upload.arrayBuffer())]);
  req.method='POST';req.url='/v1/audio/transcriptions';req.headers={'content-type':upload.headers.get('content-type')};
  let called=false; let status; let body;
  const res={writeHead(s){status=s;},end(b){body=JSON.parse(b);}};
  await privateAudio({url:'https://proxy/v1',upstreamKey:'test'},async(url,options)=>{
    called=true; assert.equal(url,'https://proxy/v1/audio/transcriptions');
    assert.equal(options.body.get('url'),null);assert.equal(options.body.get('language'),null);
    assert.equal(options.body.get('model'),model);
    return Response.json({text});
  })(req,res);
  return {called,status,body};
}
test('multilingual dictation strips unrelated fields without forcing English',async()=>{
  const result=await call('whisper-large-v3');
  assert.equal(result.status,200);assert.equal(result.body.text,'שלום hello привет');
});
test('arbitrary models cannot pass the private broker',async()=>{
  const result=await call('owner-private-model');assert.equal(result.status,400);assert.equal(result.called,false);
});
test('empty transcript is not presented as success',async()=>{assert.equal((await call('whisper-large-v3','')).status,422);});
