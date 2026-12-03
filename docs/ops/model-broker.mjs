import {privateMusic} from './private-music.mjs';
import {privateAudio} from './private-audio.mjs';
import {privateRealtime} from './private-realtime.mjs';
import {privateWeb} from './private-web.mjs';
import {privateSpeech} from './private-speech.mjs';
import {privatePush} from './private-push.mjs';
import {privateCode} from './private-code.mjs';
import {privateGeneration} from './private-generation.mjs';
import http from 'node:http';
import {readFileSync,chmodSync,existsSync,unlinkSync} from 'node:fs';
import {sharedDevices} from './shared-devices.mjs';
const cfg=JSON.parse(readFileSync(process.env.TILLER_BROKER_CONFIG,'utf8'));
const generation=privateGeneration(cfg,'/var/lib/'+process.env.TILLER_BROKER_STATE+'/video-jobs.json');
const devices=sharedDevices(cfg);
const audio=privateAudio(cfg);
const music=privateMusic();
const realtime=privateRealtime(cfg);
const web=privateWeb();
const speech=privateSpeech(cfg);
const push=privatePush();
const code=privateCode((process.env.TILLER_BROKER_SOCKET||'').replace('-model/model.sock','-code/code.sock'));
const sock=process.env.TILLER_BROKER_SOCKET;
if (!sock) throw new Error('TILLER_BROKER_SOCKET is required');
let catalogue=null;
const PINNED=['deepseek-flash','or/deepseek/deepseek-v4.1-flash-1017','deepseek/deepseek-v4.1-flash-1017','volcengine/deepseek-v4-1-flash-261017'];
async function models(){
 if(catalogue && Date.now()-catalogue.at<60000)return catalogue.data;
 const r=await fetch(cfg.url+'/models',{redirect:'error',headers:{authorization:'Bearer '+cfg.upstreamKey},signal:AbortSignal.timeout(30000)});
 if(!r.ok)throw Error('Model catalogue unavailable');
 const body=await r.json();
 const data=body.data.filter(m=>typeof m.id==='string').map(m=>({id:m.id,object:'model',...(typeof m.owned_by==='string'?{owned_by:m.owned_by}:{})}));
 // Workspace defaults stay addressable when the upstream listing drops a vendor-prefixed alias.
 for(const id of PINNED)if(!data.some(m=>m.id===id))data.push({id,object:'model',owned_by:id.includes('/')?id.split('/')[0]:'pinned'});
 catalogue={at:Date.now(),data};return data;
}
if(existsSync(sock))unlinkSync(sock);
const server=http.createServer(async(req,res)=>{
 try {
  if(req.headers.authorization!=='Bearer '+cfg.clientKey){res.writeHead(401).end();return;}
  if(await devices(req,res))return;
  if(await audio(req,res))return;
  if(await speech(req,res))return;
  if(await push(req,res))return;
  if(await code(req,res))return;
  if(await generation(req,res))return;
  if(await music(req,res))return;
  if(await realtime(req,res))return;
  if(await web(req,res))return;
  if(req.method==='GET'&&req.url==='/v1/models'){res.setHeader('content-type','application/json');res.end(JSON.stringify({data:await models()}));return;}
  if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(403).end();return;}
  // Replayed history carries base64 photos; a phone picture alone is several MB.
  let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>32_000_000){res.writeHead(413).end();return;}chunks.push(chunk);}
  const body=JSON.parse(Buffer.concat(chunks).toString());
  if(typeof body.model!=='string'||!(await models()).some(m=>m.id===body.model)){res.writeHead(403).end();return;}
  const upstream=await fetch(cfg.url+'/chat/completions',{method:'POST',redirect:'error',headers:{authorization:'Bearer '+cfg.upstreamKey,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(240000)});
  res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')||'application/json','cache-control':'no-store'});
  for await(const chunk of upstream.body)res.write(chunk);res.end();
 } catch {if(!res.headersSent)res.writeHead(502);res.end();}
});
server.listen(sock,()=>chmodSync(sock,0o660));
