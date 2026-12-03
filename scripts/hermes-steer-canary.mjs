// Synthetic, tools-disabled run. Never reads or modifies an existing conversation.
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
const env=readFileSync(process.env.HOME+'/.config/tiller/env','utf8');
for(const name of ['TILLER_HERMES_MODEL','TILLER_HERMES_PROVIDER','TILLER_HERMES_URL','TILLER_HERMES_KEY']){
 const value=env.match(new RegExp('^'+name+'=(.*)$','m'))?.[1];
 if(value)process.env[name]=value.trim().replace(/^['"]|['"]$/g,'');
}
if(!process.env.QA_STATE_DIR)throw Error('Use an isolated QA_STATE_DIR');
process.env.TILLER_STATE_DIR=process.env.QA_STATE_DIR;
const {HermesEngine}=await import('../server/src/hermes.ts');
const engine=new HermesEngine();
const thread=await engine.startThread();
const clientId='steer-qa-'+randomUUID();
let response='',result,steering=false,accepted=false;
let finish;
const done=new Promise(r=>{finish=r;});
engine.on('notification',e=>{
 if(e.params?.threadId!==thread.id)return;
 if(e.method==='item/agentMessage/delta')response+=e.params.delta;
 if(e.method==='turn/completed'){result=e.params.turn;finish();}
});
const timeout=setTimeout(()=>{void engine.interrupt(thread.id);finish();},60000);
try{
 await engine.startTurn(thread.id,'Synthetic QA. No tools or memory. Write a long numbered list of 200 ordinary tree names.',''+clientId,undefined,{toolChoice:'none'});
 for(let i=0;i<60&&!result;i++){
  await new Promise(r=>setTimeout(r,200));
  try{
   steering=true;
   await engine.steer(thread.id,'hermes-turn-'+clientId,'Correction: stop the list. Reply only TILLER_STEER_CONFIRMED.');
   accepted=true;break;
  }catch(error){
   if(!/not ready|Turn finished before steering/.test(String(error.message)))throw error;
  }
 }
 await done;
 console.log(JSON.stringify({accepted,attempted:steering,status:result?.status,correctionObserved:response.includes('TILLER_STEER_CONFIRMED')}));
 if(!accepted||result?.status!=='completed'||!response.includes('TILLER_STEER_CONFIRMED'))process.exitCode=1;
}finally{clearTimeout(timeout);if(!result)await engine.interrupt(thread.id);}
