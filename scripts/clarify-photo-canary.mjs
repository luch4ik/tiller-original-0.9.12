/** Only synthetic image data; creates and archives a dedicated QA conversation. */
import {deflateSync} from 'node:zlib';
import {request,sessionToken} from './away-check.mjs';
const base='http://127.0.0.1:4173';
const rpc=async(method,params)=>(await request(base,'/api/rpc',{method,params})).result;
function crc(bytes) { let value=0xffffffff; for(const b of bytes){value^=b;for(let n=0;n<8;n++)value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0; }
function chunk(name,data){const type=Buffer.from(name),size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE(crc(Buffer.concat([type,data])));return Buffer.concat([size,type,data,sum]);}
const header=Buffer.alloc(13);header.writeUInt32BE(64,0);header.writeUInt32BE(64,4);header[8]=8;header[9]=2;
const pixels=Buffer.alloc(64*(1+64*3));for(let y=0;y<64;y++)for(let x=0;x<64;x++)pixels[y*193+1+x*3+2]=255;
const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
let threadId,completed=false;
try {
  const thread=await rpc('thread/start',{engine:'hermes'});threadId=thread.thread.id;
  console.log('Synthetic clarification QA thread:',threadId);
  await rpc('turn/start',{threadId,input:[{type:'text',text:'Synthetic Tiller clarification test. First call the clarify tool to ask me to attach a photo. Wait for my reply. Then use vision_analyze to inspect ONLY the image attached to that reply and report its dominant color in one word. Do not guess. Do not use terminal, memory, web, or other tools.'}],clientUserMessageId:'clarify-photo-'+Date.now()});
  let question;const deadline=Date.now()+120000;
  while(Date.now()<deadline){question=(await request(base,'/api/clarifies')).clarifies.find(q=>q.threadId===threadId);if(question)break;await new Promise(r=>setTimeout(r,1000));}
  if(!question)throw new Error('Agent did not request clarification within 120s');
  const upload=await fetch(base+'/api/upload?name=synthetic-color.png',{method:'POST',headers:{authorization:'Bearer '+sessionToken(),'content-type':'application/octet-stream'},body:png,signal:AbortSignal.timeout(15000)});
  if(!upload.ok)throw new Error('Upload HTTP '+upload.status);
  const {path}=await upload.json();
  await request(base,'/api/clarifies/'+question.id,{answer:'',attachments:[path]});
  console.log('Photo-only clarification accepted');
  const end=Date.now()+120000;
  while(Date.now()<end){
    const result=await rpc('thread/resume',{threadId});
    const turns=result.thread.turns??[];const last=turns.at(-1);
    const replies=turns.flatMap(t=>t.items??[]).filter(i=>i.type==='agentMessage').map(i=>i.text??'').join(' ');
    // Historical tool rows are individually marked completed while the run
    // continues. Only an assistant reply is evidence of a finished answer.
    if(last && replies){
      completed=true;console.log(JSON.stringify({status:last.status,reply:replies.slice(0,300)}));
      if(last.status!=='completed'||!replies.toLowerCase().includes('blue'))throw new Error('Image interpretation not verified');
      console.log('PASS actual photo-only clarify -> agent reports blue');break;
    }
    await new Promise(r=>setTimeout(r,1000));
  }
  if(!completed)throw new Error('Reply timeout');
} finally {
  if(threadId){if(!completed)await rpc('turn/interrupt',{threadId}).catch(()=>{});await rpc('thread/archive',{threadId}).catch(()=>{});}
}
