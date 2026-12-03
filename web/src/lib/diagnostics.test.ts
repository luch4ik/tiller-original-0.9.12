import test from 'node:test';
import assert from 'node:assert/strict';
import {configureDiagnostics,diagnostic,flushDiagnostics} from './diagnostics.js';

test('diagnostics stay off until consent and stop after server revocation',async()=>{
  const previous=globalThis.fetch;const batches:unknown[]=[];
  try{
    globalThis.fetch=async(_url,options)=>{batches.push(JSON.parse(String(options?.body)));return new Response('{}',{status:409});};
    configureDiagnostics(false,1);
    diagnostic('client.lifecycle',{state:'visible',platform:'web'});
    await flushDiagnostics();assert.equal(batches.length,0);
    configureDiagnostics(true,2);
    diagnostic('client.lifecycle',{state:'visible',platform:'web'});
    await new Promise(resolve=>setTimeout(resolve,0));
    diagnostic('client.lifecycle',{state:'hidden',platform:'web'});
    await flushDiagnostics();assert.equal(batches.length,1);
    assert.equal((batches[0] as {consentVersion:number}[])[0].consentVersion,2);
  }finally{globalThis.fetch=previous;configureDiagnostics(false,0);}
});
test('a response from an old consent generation cannot revoke a newer grant',async()=>{
  const previous=globalThis.fetch;let release:((response:Response)=>void)|undefined;let calls=0;
  try{
    globalThis.fetch=async()=>{calls++;if(calls===1)return new Promise<Response>(resolve=>{release=resolve;});return new Response('{}');};
    configureDiagnostics(true,2);
    diagnostic('client.lifecycle',{state:'visible',platform:'web'});
    await new Promise(resolve=>setTimeout(resolve,0));
    configureDiagnostics(false,0);configureDiagnostics(true,3);
    release!(new Response('{}',{status:409}));
    await new Promise(resolve=>setTimeout(resolve,0));
    diagnostic('client.failure',{source:'javascript',fatal:0});
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(calls,2);
  }finally{configureDiagnostics(false,0);globalThis.fetch=previous;}
});
