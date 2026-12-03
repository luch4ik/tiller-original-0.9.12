import type {UploadStore} from './uploads.js';
import {GenerationError} from './videoJobs.js';
import type {VideoJobs} from './videoJobs.js';
const active=new WeakSet<UploadStore>();
// Defined in videoJobs.js (plain JS) so the private model broker can load it
// under `/usr/bin/node`, which has no .js -> .ts resolution. Re-exported here
// because index.ts imports it from this module.
export {GenerationError};
function prompt(value:unknown):string {
 if(typeof value!=='string'||!value.trim()||value.length>4000)throw new GenerationError('Use a prompt of 1–4000 characters.',400);
 return value;
}
async function boundedJson(r:Response){
 if(!r.ok)throw new GenerationError(r.status===404?'Video job not found in this workspace.':'Generation provider unavailable; no model fallback was used.',[400,404,429,503].includes(r.status)?r.status:502);
 let size=0;const chunks=[];if(!r.body)throw new GenerationError('Empty generation response.');
 for await(const c of r.body as any){size+=c.length;if(size>35000000)throw new GenerationError('Generated output exceeded the size limit.');chunks.push(c);}
 return JSON.parse(Buffer.concat(chunks).toString());
}
export async function workspaceImage(text:unknown,model:unknown,uploads:UploadStore,base:string,fetcher=fetch){
 const input=prompt(text);
 if(model!==undefined&&model!=='gpt-image-2')throw new GenerationError('Image generation uses GPT Image 2 through the v1 proxy.',400);
 if(active.has(uploads))throw new GenerationError('Image generation is busy.',429);
 active.add(uploads);
 try {
 const r=await fetcher(base+'/v1/images/generations',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({model:'gpt-image-2',prompt:input,n:1,size:'1024x1024',quality:'low',output_format:'png'}),signal:AbortSignal.timeout(190000)});
 const data=await boundedJson(r);const b64=data.data?.[0]?.b64_json;
 if(typeof b64!=='string')throw new GenerationError('Image provider returned no inline image.');
 const bytes=Buffer.from(b64,'base64');if(bytes.length<32||bytes.length>25*1024*1024||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new GenerationError('Invalid image response.');
 return {...uploads.put(bytes,'image.png'),model:'gpt-image-2'};
 }finally{active.delete(uploads);}
}
export async function workspaceVideo(base:string,text:unknown,model:unknown,image:unknown,fetcher=fetch,jobs?:VideoJobs){
 const input=prompt(text);if((model!==undefined&&model!=='seedance2.5')||image!==undefined)throw new GenerationError('Video currently supports text prompts with Seedance 2.5.',400);
 if(jobs)return jobs.start({prompt:input,model:'seedance2.5'});
 return boundedJson(await fetcher(base+'/v1/private/generation/video',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({prompt:input,model:'seedance2.5'}),signal:AbortSignal.timeout(35000)}));
}
const completed=new WeakMap<UploadStore,Map<string,{path:string;expiresAt:number|null}>>();
export async function workspaceVideoPoll(base:string,id:string,uploads:UploadStore,fetcher=fetch,jobs?:VideoJobs){
 if(!/^[a-f0-9-]{36}$/.test(id))throw new GenerationError('Video job not found in this workspace.',404);
 let cache=completed.get(uploads);if(!cache){cache=new Map();completed.set(uploads,cache);}
 for(const [key,value] of cache)if(value.expiresAt!==null&&value.expiresAt<Date.now())cache.delete(key);
 if(cache.has(id))return {status:'done',...cache.get(id)};
 const data=jobs?await jobs.poll(id):await boundedJson(await fetcher(base+'/v1/private/generation/video/'+id,{signal:AbortSignal.timeout(95000)}));
 if(data.status==='missing')throw new GenerationError('Video job not found in this workspace.',404);
 if(data.status!=='done')return {status:data.status==='failed'?'failed':'pending',...(data.status==='failed'?{error:'Video provider failed; no model fallback was used.'}:{})};
 // The proxy hands back Runway's own task JSON, so a finished render arrives as
 // a URL. The inline-base64 path stays for the private/isolated broker, which
 // does return b64_json.
 let bytes: Buffer;
 if(typeof data.url==='string'){
  if(!/^https:\/\//.test(data.url))throw new GenerationError('Video returned an unusable output URL.');
  const media=await fetcher(data.url,{signal:AbortSignal.timeout(180000)});
  if(!media.ok||!media.body)throw new GenerationError('Video download failed.');
  const chunks:Buffer[]=[];let size=0;
  for await(const chunk of media.body as any){size+=chunk.length;if(size>25*1024*1024)throw new GenerationError('Video exceeded the size limit.');chunks.push(chunk);}
  bytes=Buffer.concat(chunks);
 }else if(typeof data.b64_json==='string'){
  bytes=Buffer.from(data.b64_json,'base64');
 }else throw new GenerationError('Video returned no output.');
 if(bytes.length<32||bytes.length>25*1024*1024||bytes.subarray(4,8).toString()!=='ftyp')throw new GenerationError('Invalid video output.');
 const saved=uploads.put(bytes,'video.mp4');cache.set(id,saved);return {status:'done',...saved};
}
