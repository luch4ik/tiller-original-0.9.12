// Existing user-requested portraits only: no new generation or real transcripts.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {sessionToken} from './away-check.mjs';
const remote = "import importlib.util,json;from pathlib import Path;s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');a=importlib.util.module_from_spec(s);s.loader.exec_module(a);w=next(w for w in json.loads(Path('/opt/tiller-releases/current/docs/ops/workspaces.json').read_text())['workspaces'] if w['id']=='gf');print(a.credential(w))";
const gf = execFileSync('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=8','example-vps-secondary','python3 -'],{input:remote,encoding:'utf8',timeout:15000}).trim();
const tokens={owner:sessionToken(),gf};
const origins={owner:'https://tiller.example.invalid',gf:'https://gf.example.invalid'};
async function get(w,route,body){return fetch(origins[w]+route,{method:body?'POST':'GET',headers:{authorization:'Bearer '+tokens[w],'content-type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(45000)});}
const versions=[];const keys=[];
for(const w of ['owner','gf']){
  const version=await get(w,'/version.json');assert.equal(version.status,200);versions.push((await version.json()).buildId);
  const key=await get(w,'/api/push/key');assert.equal(key.status,200);keys.push(JSON.stringify(await key.json()));
  assert.equal((await get(w,'/api/calls')).status,200);
  assert.equal((await get(w,'/api/push/subscribe',{endpoint:'https://example.com',keys:{}})).status,400);
}
assert.equal(versions[0],versions[1],'Shared builds have not converged');
assert.notEqual(keys[0],keys[1],'Workspace push identities must differ');
for(const name of ['front_watercolor','three_quarter_watercolor','side_watercolor']){
  const file='/root/.hermes/cache/images/watercolor_actual/'+name+'.jpg';
  const ref='/hermes-media/'+Buffer.from(file).toString('base64url')+'.jpg';
  const route='/api/fs/media?path='+encodeURIComponent(ref);
  const owner=await get('owner',route);assert.equal(owner.status,200,'Owner portrait download');
  const bytes=Buffer.from(await owner.arrayBuffer());assert.equal(bytes.readUInt16BE(0),0xffd8);assert.ok(bytes.length>1000);
  assert.ok([403,404].includes((await get('gf',route)).status),'GF must not read owner portrait');
  console.log(JSON.stringify({portrait:name,ownerBytes:bytes.length,gfDenied:true}));
}
const code=await get('gf','/api/rpc',{method:'command/exec',params:{command:['/usr/bin/env','bash','-lc','test "$PWD" = /workspace && test ! -r /root/.hermes/.env && test ! -r /home/tiller-gf/.hermes/.env && printf SHELL_ISOLATED_OK']}});
assert.equal(code.status,200);const result=(await code.json()).result;assert.equal(result.exitCode,0);assert.match(result.stdout,/SHELL_ISOLATED_OK/);
console.log(JSON.stringify({buildId:versions[0],scopedPushIdentity:true,callHistoryRoutes:true,subscriptionValidation:true,isolatedShell:true,phoneNotificationDelivery:false}));
