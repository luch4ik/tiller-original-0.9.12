import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {privateRealtime} from './private-realtime.mjs';
test('realtime broker is fail-closed and does not intercept other endpoints',async()=>{
 const route=privateRealtime({});let status;
 const res={writeHead(s){status=s;},end(){}};
 assert.equal(await route({url:'/v1/chat/completions'},res),false);
 assert.equal(await route({url:'/v1/realtime/calls'},res),true);assert.equal(status,503);
});
test('realtime broker replaces credentials and preserves bounded SDP',async()=>{
 let options,url,status,result;
 const route=privateRealtime({realtimeUrl:'http://127.0.0.1:9094',realtimeKey:'secret'},async(u,o)=>{url=u;options=o;return new Response('v=0 answer',{status:201,headers:{'content-type':'application/sdp'}});});
 const req=Readable.from([Buffer.from('offer')]);Object.assign(req,{url:'/v1/realtime/calls',method:'POST',headers:{authorization:'Bearer private','content-type':'multipart/form-data; boundary=x'}});
 await route(req,{writeHead(s){status=s;},end(b){result=b;}});
 assert.equal(url,'http://127.0.0.1:9094/v1/realtime/calls');assert.equal(options.headers.authorization,'Bearer secret');
 assert.equal(status,201);assert.equal(result.toString(),'v=0 answer');
});
