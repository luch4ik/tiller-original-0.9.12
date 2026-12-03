import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {privateMusic} from './private-music.mjs';

async function invoke(handler, {method='POST', url='/v1/music/recognize', chunks=[]}={}) {
  const req=Readable.from(chunks); req.method=method; req.url=url;
  let status, body;
  const handled=await handler(req,{writeHead(value){status=value;},end(value){body=JSON.parse(value);}});
  return {handled,status,body};
}
test('music route does not intercept other broker paths',async()=>{
  assert.equal((await invoke(privateMusic(),{url:'/v1/chat/completions'})).handled,false);
});
test('music route requires POST',async()=>{
  assert.equal((await invoke(privateMusic(),{method:'GET'})).status,405);
});
test('empty clips fail and release the single-request gate',async()=>{
  const handler=privateMusic();
  assert.equal((await invoke(handler)).status,400);
  assert.equal((await invoke(handler)).status,400);
});
test('oversized clips fail before a worker starts',async()=>{
  const handler=privateMusic();
  assert.equal((await invoke(handler,{chunks:[Buffer.alloc(2*1024*1024+1)]})).status,413);
  assert.equal((await invoke(handler)).status,400);
});
