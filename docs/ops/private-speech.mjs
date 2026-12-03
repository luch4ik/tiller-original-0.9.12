/** Speech-only workspace egress. No arbitrary URLs, models or provider fields. */
export function privateSpeech(cfg, fetcher=fetch) {
  let active=0;
  return async(req,res)=>{
    if(req.url!=='/v1/audio/speech')return false;
    const reply=(status,error)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({error}));};
    if(req.method!=='POST'){reply(405,'POST required');return true;}
    if(active>=2){reply(429,'Speech is busy');return true;}
    active++;
    try {
      const chunks=[];let size=0;
      for await(const c of req){size+=c.length;if(size>16000){reply(413,'Speech text too large');return true;}chunks.push(c);}
      let body;
      try {body=JSON.parse(Buffer.concat(chunks).toString());}catch{reply(400,'Invalid speech request');return true;}
      if(typeof body?.input!=='string'||!body.input.trim()||body.input.length>3000||body.model!=='sonic-2'||body.voice!==undefined){reply(400,'Invalid speech request');return true;}
      const r=await fetcher(cfg.url+'/audio/speech',{method:'POST',redirect:'error',headers:{authorization:'Bearer '+cfg.upstreamKey,'content-type':'application/json'},
        body:JSON.stringify({model:'sonic-2',input:body.input}),signal:AbortSignal.timeout(90000)});
      if(!r.ok){reply(502,'Speech provider unavailable');return true;}
      if(!(r.headers.get('content-type')||'').startsWith('audio/'))throw Error('Not audio');
      const audio=[];let bytes=0;
      for await(const c of r.body){bytes+=c.length;if(bytes>10*1024*1024)throw Error('Oversized audio');audio.push(c);}
      if(bytes<200)throw Error('Empty audio');
      res.writeHead(200,{'content-type':r.headers.get('content-type'),'cache-control':'no-store'});res.end(Buffer.concat(audio));
    }catch{reply(502,'Speech generation failed');}finally{active--;}
    return true;
  };
}
