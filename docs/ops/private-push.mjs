import {pushEndpointAllowed} from '../../server/src/pushPolicy.js';

/** Relays already encrypted browser push. No subscription state or private keys. */
export function privatePush(fetcher=fetch, now=Date.now) {
  let active=0,windowStart=now(),sent=0;
  return async(req,res)=>{
    if(req.url!=='/v1/private/push')return false;
    const reply=(status,error)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(error?{error}:{ok:true}));};
    if(req.method!=='POST'){reply(405,'POST required');return true;}
    if(now()-windowStart>=60000){windowStart=now();sent=0;}
    if(active>=4||sent>=60){reply(429,'Notifications busy');return true;}
    active++;sent++;
    try {
      let size=0;const chunks=[];
      for await(const c of req){size+=c.length;if(size>24000){reply(413,'Request too large');return true;}chunks.push(c);}
      let data;try{data=JSON.parse(Buffer.concat(chunks).toString());}catch{reply(400,'Invalid request');return true;}
      if(!pushEndpointAllowed(data?.endpoint)||typeof data.body!=='string'||data.body.length>12000||!/^[A-Za-z0-9+/]*={0,2}$/.test(data.body)||!data.headers||typeof data.headers!=='object'){reply(400,'Invalid push request');return true;}
      const body=Buffer.from(data.body,'base64');
      if(body.length<1||body.length>8192){reply(400,'Invalid push size');return true;}
      const headers={'TTL':'600'};
      const allowed=['authorization','content-encoding','content-type','crypto-key','encryption','urgency'];
      for(const [key,value] of Object.entries(data.headers)){
        if(!allowed.includes(key.toLowerCase()))continue;
        if(typeof value!=='string'||value.length>2048||[...value].some(c=>c.charCodeAt(0)<32)){reply(400,'Invalid push headers');return true;}
        headers[key.toLowerCase()]=value;
      }
      if(headers['content-encoding']!=='aes128gcm'||!headers.authorization){reply(400,'Encrypted push required');return true;}
      const r=await fetcher(data.endpoint,{method:'POST',headers,body,redirect:'error',signal:AbortSignal.timeout(15000)});
      await r.body?.cancel();
      if([404,410].includes(r.status))reply(r.status,'Subscription expired');
      else if(!r.ok)reply(502,'Push service unavailable');
      else reply(200);
    }catch{reply(502,'Push delivery unavailable');}finally{active--;}
    return true;
  };
}
