// Synthetic terminal-only QA: no generation, devices, memory or user files.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {sessionToken} from './away-check.mjs';
const workspace=process.argv[2] || 'owner';
assert.ok(['owner','gf'].includes(workspace));
const credentialCode="import importlib.util,json;from pathlib import Path;s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');a=importlib.util.module_from_spec(s);s.loader.exec_module(a);w=next(w for w in json.loads(Path('/opt/tiller-releases/current/docs/ops/workspaces.json').read_text())['workspaces'] if w['id']=='gf');print(a.credential(w))";
const token=workspace==='owner'?sessionToken():execFileSync('ssh',['-o','BatchMode=yes','example-vps-secondary','python3 -'],{input:credentialCode,encoding:'utf8',timeout:15000}).trim();
const base=workspace==='owner'?'https://tiller.example.invalid':'https://gf.example.invalid';
async function rpc(method,params){const r=await fetch(base+'/api/rpc',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({id:Date.now(),method,params}),signal:AbortSignal.timeout(35000)});const b=await r.json();assert.ok(r.ok && b.result,method+' failed');return b.result;}
const thread=(await rpc('thread/start',{engine:'hermes'})).thread.id;
const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),180000);
let delivered=false,completed=false,receiptId=null,tracking=false;
try{
 const response=await fetch(base+'/api/events',{headers:{authorization:'Bearer '+token},signal:controller.signal});assert.ok(response.ok);
 const read=(async()=>{let buffer='';for await(const chunk of response.body){buffer+=new TextDecoder().decode(chunk);let cut;while((cut=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,cut);buffer=buffer.slice(cut+2);const line=frame.split('\n').find(l=>l.startsWith('data:'));if(!line)continue;let e;try{e=JSON.parse(line.slice(5));}catch{continue;}const p=e.params;if(p?.threadId!==thread)continue;
 if(JSON.stringify(p).includes('durable_original_conversation'))tracking=true;
 if(e.method==='turn/completed')completed=true;
 if(e.method==='item/completed'&&p.item?.type==='agentMessage'&&p.item.id?.startsWith('hermes-delivery-')&&p.item.text.includes('TILLER_BACKGROUND_QA_OK')){delivered=true;receiptId=p.item.id;controller.abort();return;}
 }}})();
 await rpc('turn/start',{threadId:thread,input:[{type:'text',text:'Synthetic background delivery QA. Call '+(workspace==='gf'?'workspace_code':'terminal')+' exactly once with command "sleep 12; printf TILLER_BACKGROUND_QA_OK", background=true'+(workspace==='owner'?', notify_on_complete=true':'')+'. Then immediately reply "Background QA started" and finish this turn without polling or waiting. No other tools, memories, files or commands.'}]});
 await read.catch(error=>{if(!delivered)throw error;});
 const history=(await rpc('thread/resume',{threadId:thread})).thread.turns;
 const persisted=history.flatMap(t=>t.items).filter(i=>i.id===receiptId);
 assert.equal(persisted.length,1,'Receipt must persist exactly once');
 assert.ok(tracking&&completed&&delivered,'Missing tracking, turn completion or delivery');
 console.log(JSON.stringify({workspace,thread,tracking,turnCompleted:completed,liveDelivery:delivered,persistedExactlyOnce:true}));
}finally{clearTimeout(timeout);controller.abort();if(!completed)await rpc('turn/interrupt',{threadId:thread}).catch(()=>{});await rpc('thread/archive',{threadId:thread});}
