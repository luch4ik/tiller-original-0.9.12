import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {CallHistory} from './callHistory.js';
test('call history persists only in its workspace and bounds excerpts',()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'tiller-calls-'));
 try{
  const first=new CallHistory(path.join(dir,'first'));const second=new CallHistory(path.join(dir,'second'));
  const row=first.record({contact:'Fixture',file:'call.wav',preset:'summary',model:'fixture',threadId:null,excerpt:'x'.repeat(900)});
  assert.equal(row.excerpt.length,600);assert.equal(second.list().length,0);
  assert.equal(second.attachThread(row.id,'hermes-other'),false);
  assert.equal(first.attachThread(row.id,'hermes-fixture'),true);
  assert.equal(new CallHistory(path.join(dir,'first')).prior('fixture')[0].threadId,'hermes-fixture');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
