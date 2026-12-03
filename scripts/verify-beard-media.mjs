import assert from 'node:assert/strict';
import {sessionToken,request} from './away-check.mjs';
const base='https://tiller.example.invalid';
for(const file of ['/root/.hermes/work/beard-tutorial-v3/raw.mp4','/root/served-files/beard-tutorial-v3-seedance25.mp4']){
  const r=await fetch(base+'/api/fs/media?path='+encodeURIComponent(file),{headers:{authorization:'Bearer '+sessionToken(),range:'bytes=0-31'},signal:AbortSignal.timeout(45000)});
  const bytes=Buffer.from(await r.arrayBuffer());
  assert.equal(r.status,206);assert.equal(bytes.length,32);assert.equal(bytes.toString('ascii',4,8),'ftyp');
  console.log(JSON.stringify({file,status:r.status,range:r.headers.get('content-range'),bytes:bytes.length}));
}
const s=await request(base,'/api/context/status');
console.log(JSON.stringify({context:s.workspace,events:s.events,collectionOff:Object.values(s.consent).every(c=>!c.sync)}));
