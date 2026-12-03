import test from 'node:test';
import assert from 'node:assert/strict';
import {sealDiagnostics,openDiagnostics} from './diagnosticVault';
test('diagnostic encryption binds workspace, rejects tampering and respects consent/retention',async()=>{
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const now=Date.now(),row={id:'fixture',device:'tab',kind:'client.failure',at:now,consentVersion:2,values:{source:'javascript',fatal:0}};
  const sealed=await sealDiagnostics(key,'owner',[row],now+86400000);
  assert.equal(key.extractable,false);
  assert.deepEqual(await openDiagnostics(key,'owner',sealed,2,7,now),[row]);
  await assert.rejects(()=>openDiagnostics(key,'gf',sealed,2,7,now));
  assert.deepEqual(await openDiagnostics(key,'owner',sealed,3,7,now),[]);
  assert.deepEqual(await openDiagnostics(key,'owner',sealed,2,7,now+86400001),[]);
  new Uint8Array(sealed.bytes)[0]^=1;
  await assert.rejects(()=>openDiagnostics(key,'owner',sealed,2,7,now));
});
test('diagnostic encrypted batches stay bounded and exclude old and future samples',async()=>{
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const now=Date.now(),row={device:'fixture',kind:'client.failure',at:now,consentVersion:1,values:{source:'native',fatal:0}};
  const sealed=await sealDiagnostics(key,'owner',Array.from({length:150},(_,i)=>({...row,id:String(i)})),now+86400000);
  assert.equal((await openDiagnostics(key,'owner',sealed,1,7,now)).length,100);
  const expired=await sealDiagnostics(key,'owner',[{...row,id:'old',at:now-2*86400000},{...row,id:'future',at:now+600000}],now+86400000);
  assert.deepEqual(await openDiagnostics(key,'owner',expired,1,1,now),[]);
});
