import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {privatePush} from './private-push.mjs';
const valid={endpoint:'https://fcm.googleapis.com/fcm/send/fixture',body:Buffer.alloc(128).toString('base64'),headers:{Authorization:'vapid fixture','Content-Encoding':'aes128gcm'}};
async function call(handler,body){
 const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.url='/v1/private/push';req.method='POST';
 let status,result;await handler(req,{writeHead(s){status=s;},end(b){result=b;}});return {status,result};
}
test('encrypted push relay strips caller headers and refuses redirects',async()=>{
 const handler=privatePush(async(url,options)=>{
  assert.equal(url,valid.endpoint);assert.equal(options.redirect,'error');
  assert.equal(options.headers.cookie,undefined);assert.equal(options.headers.TTL,'600');
  assert.equal(options.body.length,128);return new Response(null,{status:201});
 });
 assert.equal((await call(handler,{...valid,headers:{...valid.headers,Cookie:'private',TTL:'99999'}})).status,200);
});
test('push relay blocks arbitrary hosts, nonstandard ports and malformed encrypted data',async()=>{
 const handler=privatePush(async()=>{throw Error('must not forward');});
 for(const endpoint of ['https://127.0.0.1/x','https://storage.googleapis.com/x','https://fcm.googleapis.com:9090/x','https://fcm.googleapis.com.evil.test/x','http://fcm.googleapis.com/x'])
  assert.equal((await call(handler,{...valid,endpoint})).status,400);
 for(const patch of [{body:''},{headers:{}},{headers:{...valid.headers,Authorization:'a'+String.fromCharCode(10)+'b'}}])
  assert.equal((await call(handler,{...valid,...patch})).status,400);
});
test('push relay preserves expired status without exposing provider bodies and rate limits',async()=>{
 const expired=await call(privatePush(async()=>new Response('secret',{status:410})),valid);
 assert.equal(expired.status,410);assert.equal(expired.result.includes('secret'),false);
 const handler=privatePush(async()=>new Response(null,{status:201}));
 for(let i=0;i<60;i++)assert.equal((await call(handler,valid)).status,200);
 assert.equal((await call(handler,valid)).status,429);
});
