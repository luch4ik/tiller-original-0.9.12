import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,statSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {VoiceJournal} from './voiceJournal.js';
test('indexed voice pages expose older calls and preserve thread isolation across restart',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-voice-pages-'));
  try {
    const journal=new VoiceJournal(dir);
    for(let i=0;i<62;i++) journal.create('token-'+i,'hermes-a');
    journal.create('other','hermes-b');
    const restored=new VoiceJournal(dir);
    const ids=new Set<string>();let cursor:string|undefined;
    do {
      const page=restored.page('hermes-a',cursor);
      assert.ok(page.calls.length<=25);
      for(const row of page.calls) {assert.ok(!ids.has(row.id));ids.add(row.id);assert.equal(restored.detail('hermes-b',row.id),undefined);}
      cursor=page.nextCursor??undefined;
    } while(cursor);
    assert.equal(ids.size,62);
    assert.throws(()=>restored.page('hermes-a','nonexistent'));
    assert.equal(restored.detail('hermes-a','../../secret'),undefined);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('voice receipts survive restart without End, isolate threads and deduplicate exchanges',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-voice-journal-'));
  try {
    const journal=new VoiceJournal(dir); journal.create('fixture-bearer','hermes-a');
    const entry={id:'caption-1',role:'user' as const,text:'x'.repeat(8000)};
    journal.append('fixture-bearer',entry);journal.append('fixture-bearer',entry);
    assert.throws(()=>journal.append('fixture-bearer',{...entry,text:'changed'}));
    const restored=new VoiceJournal(dir);
    assert.equal(restored.history('hermes-a')[0].exchanges.length,1);
    assert.equal(restored.history('hermes-a')[0].exchanges[0].text.length,8000);
    assert.deepEqual(restored.history('hermes-other'),[]);
    restored.end('fixture-bearer');assert.equal(restored.history('hermes-a')[0].ended,true);
    const file=path.join(dir,readdirSync(dir)[0]);
    assert.equal(statSync(file).mode & 0o777,0o600);
    assert.equal(readFileSync(file,'utf8').includes('fixture-bearer'),false);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
