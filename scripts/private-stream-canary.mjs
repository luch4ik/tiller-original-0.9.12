/** Run on VPS: compare public SSE answer with persisted synthetic tool turn. */
import {execFileSync} from 'node:child_process';
const token=execFileSync('python3',['-c',
  "import importlib.util,json;s=importlib.util.spec_from_file_location('a','/opt/tiller-releases/current/scripts/activate-shared.py');a=importlib.util.module_from_spec(s);s.loader.exec_module(a);w=next(w for w in json.load(open('/opt/tiller-releases/current/docs/ops/workspaces.json'))['workspaces'] if w['id']=='gf');print(a.credential(w))"],{encoding:'utf8'}).trim();
const base='https://gf.example.invalid';
async function rpc(method,params){const r=await fetch(base+'/api/rpc',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({method,params})});const b=await r.json();if(!r.ok||!b.result)throw Error('QA RPC failed');return b.result;}
const thread=(await rpc('thread/start',{engine:'hermes'})).thread.id;
const controller=new AbortController();
const deadline=setTimeout(()=>controller.abort(),150000);
let completed=false, final='', tool=false, status;
try{
 const response=await fetch(base+'/api/events',{headers:{authorization:'Bearer '+token},signal:controller.signal});
 if(!response.ok)throw Error('SSE failed');
const read=(async()=>{let buffer='';for await(const chunk of response.body){buffer+=new TextDecoder().decode(chunk);let cut;while((cut=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,cut);buffer=buffer.slice(cut+2);const line=frame.split('\n').find(l=>l.startsWith('data:'));if(!line)continue;let e;try{e=JSON.parse(line.slice(5));}catch{continue;}const p=e.params;if(p?.threadId!==thread)continue;if(e.method==='item/completed'&&p.item?.type==='agentMessage')final=p.item.text;if(e.method==='item/completed'&&p.item?.type==='dynamicToolCall')tool=true;if(e.method==='turn/completed'){completed=true;status=p.turn.status;controller.abort();return;}}}})();
 await rpc('turn/start',{threadId:thread,input:[{type:'text',text:'Synthetic QA only. Say a short sentence that you will check the task list, then call todo to read the current list. Finally reply exactly STREAM_FINAL_OK. Do not save memories or use other tools.'}]});
 await read.catch(error=>{if(!completed)throw error;});
 const history=(await rpc('thread/resume',{threadId:thread})).thread.turns;
 const persisted=history.flatMap(t=>t.items).filter(i=>i.type==='agentMessage').map(i=>i.text);
 const ok=completed&&status==='completed'&&tool&&final.includes('STREAM_FINAL_OK')&&persisted.some(t=>t.includes('STREAM_FINAL_OK'));
 console.log(JSON.stringify({publicStream:true,completed,status,tool,finalReplyDelivered:final.includes('STREAM_FINAL_OK'),persisted: persisted.some(t=>t.includes('STREAM_FINAL_OK')),pass:ok}));
 if(!ok)process.exitCode=1;
}finally{clearTimeout(deadline);controller.abort();if(!completed)await rpc('turn/interrupt',{threadId:thread}).catch(()=>{});await rpc('thread/archive',{threadId:thread});}
