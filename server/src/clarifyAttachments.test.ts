import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {UploadStore} from './uploads.js';
import {clarifyInput, localClarifyAnswer} from './clarifyAttachments.js';

test('clarification accepts photo-only and caption-plus-photo answers', () => {
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-clarify-'));
  try {
    const store=new UploadStore(dir);
    const photo=store.put(Buffer.from('test image'),'camera.jpg');
    const only=clarifyInput('',[photo.path],store);
    assert.match(only.text,/inspect/);
    assert.deepEqual(only.input[1],{type:'localImage',path:photo.path});
    assert.equal(clarifyInput('  Here it is  ',[photo.path],store).text,'Here it is');
    assert.ok(localClarifyAnswer('Caption',[photo.path]).includes('image/file reading tool'));
    assert.deepEqual(clarifyInput('Yes',undefined,store).paths,[]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('clarification rejects missing, unowned, invalid and excessive photos', () => {
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-clarify-'));
  try {
    const store=new UploadStore(dir);
    assert.throws(()=>clarifyInput('',[],store),/Write an answer/);
    assert.throws(()=>clarifyInput('x',{},store),/at most/);
    assert.throws(()=>clarifyInput('x',Array(21).fill('/tmp/x.jpg'),store),/at most/);
    assert.throws(()=>clarifyInput('x',['/etc/secret.jpg'],store),/missing or expired/);
    const file=store.put(Buffer.from('not an image'),'file.txt');
    assert.throws(()=>clarifyInput('x',[file.path],store),/must be photos/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
