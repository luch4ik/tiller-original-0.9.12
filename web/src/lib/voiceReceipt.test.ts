import test from 'node:test';
import assert from 'node:assert/strict';
import {sendVoiceReceipt} from './voiceReceipt.js';
test('voice receipts retry the same payload and do not keepalive oversized End requests',async()=>{
  const calls:RequestInit[]=[];
  const fetcher=(async (_url,opts)=>{calls.push(opts!);return new Response(null,{status:calls.length===1?503:204});}) as typeof fetch;
  assert.equal(await sendVoiceReceipt('end',{text:'א'.repeat(30_000)},fetcher),true);
  assert.equal(calls.length,2);assert.equal(calls[0].body,calls[1].body);assert.equal(calls[0].keepalive,false);
});
test('expired tokens are not retried',async()=>{
  let calls=0;
  assert.equal(await sendVoiceReceipt('end',{},(async()=>{calls++;return new Response(null,{status:401});}) as typeof fetch),false);
  assert.equal(calls,1);
});
