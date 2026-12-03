/** Narrow signaling egress. A private process never sees upstream credentials. */
export function privateRealtime(cfg, fetcher=fetch) {
  return async (req,res) => {
    if(!['/v1/realtime/models','/v1/realtime/calls'].includes(req.url))return false;
    const reply=(status,body)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body));};
    if(!cfg.realtimeUrl || !cfg.realtimeKey){reply(503,{error:'Realtime not configured'});return true;}
    const isModels=req.url.endsWith('/models');
    if(req.method!==(isModels?'GET':'POST')){reply(405,{error:'Method not allowed'});return true;}
    let body;
    if(!isModels){
      const chunks=[];let size=0;
      for await(const chunk of req){size+=chunk.length;if(size>80000){reply(413,{error:'Voice request too large'});return true;}chunks.push(chunk);}
      body=Buffer.concat(chunks);
    }
    try {
      const upstream=await fetcher(cfg.realtimeUrl+req.url,{method:req.method,redirect:'error',
        headers:{authorization:'Bearer '+cfg.realtimeKey,...(!isModels?{'content-type':req.headers['content-type']||''}:{})},body,signal:AbortSignal.timeout(30000)});
      const data=await upstream.arrayBuffer();
      if(data.byteLength>80000)throw Error('Oversized answer');
      res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')||'application/json','cache-control':'no-store'});res.end(Buffer.from(data));
    }catch{reply(502,{error:'Realtime connection unavailable'});}
    return true;
  };
}
