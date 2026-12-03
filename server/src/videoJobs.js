import {readFileSync,writeFileSync,renameSync,mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
/** A generation failure carrying the HTTP status a client should see. It is
 * defined here, in a plain-JS module, because the private model broker loads
 * this file under `/usr/bin/node` with no TypeScript resolution — importing it
 * from `workspaceGeneration.ts` killed the broker with ERR_MODULE_NOT_FOUND. */
export class GenerationError extends Error {constructor(message,status=502){super(message);this.status=status;}}
/** Upstream statuses a client can act on keep their meaning; anything else is the provider's fault. */
const passThrough=s=>[400,404,429,503].includes(s)?s:502;
/** Poll failures that say nothing about the job itself: ask again later. */
const transient=e=>!(e instanceof GenerationError)||[429,502,503].includes(e.status);
/** A corrupt state file is moved aside and the store starts empty. Throwing here
 * ran at module load in index.ts, which under systemd is a crash loop, not a lost list. */
function load(file){
 let raw;try{raw=readFileSync(file,'utf8');}catch(e){if(e.code!=='ENOENT')console.error(`[video] jobs unreadable, starting empty: ${e.message}`);return {};}
 try{const jobs=JSON.parse(raw);if(!jobs||typeof jobs!=='object'||Array.isArray(jobs))throw Error('not an object');return jobs;}
 catch(e){const aside=`${file}.corrupt-${Date.now()}`;try{renameSync(file,aside);}catch{/* keep going without it */}console.error(`[video] jobs corrupt (${e.message}); moved to ${aside}, starting empty`);return {};}
}
/** Persistent, per-workspace mapping. No caller-controlled upstream IDs or URLs. */
export class VideoJobs {
 constructor(file,url,key='',fetcher=fetch){this.file=file;this.url=url;this.key=key;this.fetcher=fetcher;this.busy=false;this.jobs=load(file);}
 save(){mkdirSync(dirname(this.file),{recursive:true,mode:0o700});writeFileSync(this.file+'.tmp',JSON.stringify(this.jobs),{mode:0o600});renameSync(this.file+'.tmp',this.file);}
 async request(path,body){
  // Typed with the upstream's own status: a plain Error became a generic 502,
  // so "rate limited, try later" and "this prompt was refused" looked the same.
  const r=await this.fetcher(this.url+path,{method:body?'POST':'GET',redirect:'error',headers:{'content-type':'application/json',...(this.key?{authorization:'Bearer '+this.key}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(35000)})
   .catch(e=>{throw new GenerationError(`Video provider unreachable (${e.message}); no model fallback was used.`,503);});
  if(!r.ok)throw new GenerationError(r.status===404?'Video job not found at the provider.':`Video provider returned HTTP ${r.status}; no model fallback was used.`,passThrough(r.status));
  const chunks=[];let size=0;for await(const c of r.body){size+=c.length;if(size>34000000)throw new GenerationError('Video too large.');chunks.push(c);}
  try{return JSON.parse(Buffer.concat(chunks).toString());}catch{throw new GenerationError('Video provider returned an unreadable answer.');}
 }
 async start(body){
  if(typeof body.prompt!=='string'||!body.prompt.trim()||body.prompt.length>4000||body.model!=='seedance2.5'||body.image!==undefined)throw new GenerationError('Invalid video request',400);
  if(this.busy)throw new GenerationError('Video generation busy',429);this.busy=true;
  try {
   for(const [id,job] of Object.entries(this.jobs))if(job.expires<Date.now())delete this.jobs[id];
   // A render the provider failed produced nothing, so it does not count against the day.
   if(Object.values(this.jobs).filter(job=>!job.failed).length>=20)throw new GenerationError('Workspace daily video limit reached',429);
   // The proxy's canonical route is PLURAL and its model id uses an underscore
   // ("seedance2_5" is the member of its _RUNWAY_VIDEO set). This store used to
   // call the singular /video/generations, which fell through to the catchall and
   // returned something that was not a real task id -- so every poll 404'd.
   // The proxy translates aspect shorthands only for the wan family; every other
   // video model gets the ratio passed through to the provider, which accepts its
   // own tokens only -- '854:480' is its 16:9, and the inherited '16:9' default is
   // rejected outright (400 invalid_value), which is why start used to fail.
   const data=await this.request('/videos/generations',{prompt:body.prompt,model:'seedance2_5',ratio:'854:480',async:true});const upstream=data.id??data.task_id??data.tid;
   if(typeof upstream!=='string'||upstream.length>200)throw new GenerationError('Invalid video task');
   const taskId=randomUUID();this.jobs[taskId]={upstream,expires:Date.now()+86400000};this.save();return {taskId,model:'seedance2.5'};
  }finally{this.busy=false;}
 }
 /** Marks the job failed (freeing its quota slot) and reports it. */
 fail(id){if(this.jobs[id]&&!this.jobs[id].failed){this.jobs[id].failed=true;try{this.save();}catch{/* the slot frees after expiry instead */}}return {status:'failed'};}
 async poll(id){
  if(!Object.hasOwn(this.jobs,id)||this.jobs[id].expires<Date.now())return {status:'missing'};
  if(this.jobs[id].failed)return {status:'failed'};
  let data;
  try{data=await this.request('/videos/'+encodeURIComponent(this.jobs[id].upstream));}
  catch(e){
   // A provider hiccup between polls is not a failed render: keep the job pending.
   if(transient(e))return {status:'pending'};
   return this.fail(id);
  }
  // The proxy forwards Runway's own task JSON: UPPERCASE status, and `output` is
  // a list of URLs. It is NOT the OpenAI-style {status, data:[{b64_json}]} shape
  // this store was originally written against.
  const status=String(data.status||'').toUpperCase();
  if(status==='FAILED'||status==='CANCELLED')return this.fail(id);
  if(status!=='SUCCEEDED')return {status:'pending'};
  const url=Array.isArray(data.output)?data.output[0]:null;
  if(typeof url!=='string'||!/^https:\/\//.test(url))return this.fail(id);
  return {status:'done',url};
 }
}
