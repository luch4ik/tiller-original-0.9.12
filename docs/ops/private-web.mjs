import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
export function privateWeb() {
  let active=0;
  return async (req,res)=>{
    if(req.url!=='/v1/private/web')return false;
    const reply=(status,body)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body));};
    if(req.method!=='POST'){reply(405,{error:'POST required'});return true;}
    if(active>=2){reply(429,{error:'Web reader busy'});return true;}
    active++;
    try {
      let size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>4096){reply(413,{error:'Request too large'});return true;}chunks.push(chunk);}
      const data=JSON.parse(Buffer.concat(chunks).toString());
      if(!['search','read'].includes(data.action)){reply(400,{error:'Invalid action'});return true;}
      const result=await new Promise((resolve,reject)=>{
        const child=spawn('/usr/local/lib/hermes-agent/venv/bin/python',[fileURLToPath(new URL('./private-web-worker.py',import.meta.url))],{env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},stdio:['pipe','pipe','ignore']});
        let output='';
        const timer=setTimeout(()=>child.kill('SIGKILL'),35000);
        child.stdout.on('data',chunk=>{output+=chunk;if(output.length>150000)child.kill('SIGKILL');});
        child.on('error',()=>{clearTimeout(timer);reject(new Error('worker unavailable'));});
        child.on('close',code=>{clearTimeout(timer);try{if(code!==0)throw new Error('worker failed');resolve(JSON.parse(output));}catch{reject(new Error('worker failed'));}});
        child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(data));
      });
      reply(200,result);
    }catch{reply(503,{error:'Public web reader unavailable'});}
    finally{active--;}
    return true;
  };
}
