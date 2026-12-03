import {VideoJobs} from '../../server/src/videoJobs.js';
export function privateGeneration(cfg,file,fetcher=fetch){
 const jobs=new VideoJobs(file,cfg.url,cfg.upstreamKey,fetcher);let active=0;
 return async(req,res)=>{
  if(req.url!=='/v1/images/generations'&&!req.url.startsWith('/v1/private/generation/'))return false;
  const reply=(status,body)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body));};
  if(active>=2){reply(429,{error:'Generation busy'});return true;}active++;
  try{
   if(req.url==='/v1/images/generations'){
    if(req.method!=='POST'){reply(405,{error:'POST required'});return true;}
    const chunks=[];let size=0;for await(const c of req){size+=c.length;if(size>20000){reply(413,{error:'Image request too large'});return true;}chunks.push(c);}
    const body=JSON.parse(Buffer.concat(chunks).toString());
    if(body.model!=='gpt-image-2'||typeof body.prompt!=='string'||!body.prompt.trim()||body.prompt.length>4000||body.image!==undefined){reply(400,{error:'Invalid image request'});return true;}
    const r=await fetcher(cfg.url+'/images/generations',{method:'POST',redirect:'error',headers:{authorization:'Bearer '+cfg.upstreamKey,'content-type':'application/json'},body:JSON.stringify({model:'gpt-image-2',prompt:body.prompt,n:1,size:'1024x1024',quality:'low',output_format:'png'}),signal:AbortSignal.timeout(185000)});
    if(!r.ok)throw Error('Image provider failed');
    const output=[];let bytes=0;for await(const c of r.body){bytes+=c.length;if(bytes>35000000)throw Error('Image too large');output.push(c);}
    const data=JSON.parse(Buffer.concat(output).toString());const b64=data.data?.[0]?.b64_json;
    if(typeof b64!=='string')throw Error('No inline image');
    reply(200,{data:[{b64_json:b64}],model:'gpt-image-2'});
   }else if(req.method==='POST'&&req.url==='/v1/private/generation/video'){
    const chunks=[];let size=0;for await(const c of req){size+=c.length;if(size>16000)throw Error();chunks.push(c);}
    reply(200,await jobs.start(JSON.parse(Buffer.concat(chunks).toString())));
   }else if(req.method==='GET'&&req.url.startsWith('/v1/private/generation/video/')){
    const result=await jobs.poll(req.url.slice('/v1/private/generation/video/'.length));reply(result.status==='missing'?404:200,result);
   }else reply(404,{error:'Unknown generation operation'});
  }catch{reply(502,{error:'Generation unavailable; no model fallback was used.'});}finally{active--;}
  return true;
 };
}
