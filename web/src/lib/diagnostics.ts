import {DiagnosticVault,type DiagnosticEvent as Event} from './diagnosticVault';
let version:number|null=null;
let queue:Event[]=[];
let busy=false;
let device:string|undefined;
let retry:ReturnType<typeof setTimeout>|undefined;
let stopMonitoring:(()=>void)|undefined;
let generation=0;
let scope='';let retention=7;let ready:Promise<void>=Promise.resolve();
let vault:DiagnosticVault|undefined;
let consentRetry:ReturnType<typeof setTimeout>|undefined;
export let diagnosticStorageError:string|null=null;
function storageFailure(){diagnosticStorageError='Encrypted browser outbox unavailable; pending diagnostics remain memory-only.';}
function getVault(){
  if(vault||typeof indexedDB==='undefined'||typeof sessionStorage==='undefined')return vault;
  let tab=sessionStorage.getItem('tiller.context.tab');
  if(!tab){tab=crypto.randomUUID();sessionStorage.setItem('tiller.context.tab',tab);}
  return vault=new DiagnosticVault(tab);
}
export function browserDiagnosticsEnabled(){return typeof sessionStorage!=='undefined'&&sessionStorage.getItem('tiller.context.diagnostics')==='true';}
export function setBrowserDiagnostics(enabled:boolean){if(typeof sessionStorage!=='undefined')sessionStorage.setItem('tiller.context.diagnostics',String(enabled));}
/** Durable replay is bound to workspace, tab and exact consent generation. */
export function configureDiagnostics(enabled:boolean, consentVersion:number,workspace=scope,retentionDays=retention,preserveOffline=false){
  if(workspace&&typeof sessionStorage!=='undefined')try {
    const previous=sessionStorage.getItem('tiller.context.workspace');
    if(previous&&previous!==workspace){enabled=false;setBrowserDiagnostics(false);}
    sessionStorage.setItem('tiller.context.workspace',workspace);
  }catch{enabled=false;storageFailure();}
  if(consentRetry)clearTimeout(consentRetry);consentRetry=undefined;
  if(preserveOffline&&typeof document!=='undefined'&&browserDiagnosticsEnabled())
    consentRetry=setTimeout(()=>{consentRetry=undefined;void refreshDiagnostics();},15000);
  if(version===(enabled?consentVersion:null)&&scope===workspace){
    if(!enabled&&!preserveOffline)try{void getVault()?.clear().catch(storageFailure);}catch{storageFailure();}
    return;
  }
  generation++;
  if(retry)clearTimeout(retry);retry=undefined;
  stopMonitoring?.();stopMonitoring=undefined;
  version=enabled?consentVersion:null;scope=workspace;retention=retentionDays;queue=[];
  const grant=generation;
  try {
    const store=getVault();
    if(enabled&&workspace&&store)ready=store.load(workspace,consentVersion,retentionDays).then(rows=>{
      if(grant===generation)queue=[...rows,...queue].slice(-100);
    }).catch(storageFailure).then(()=>{if(grant===generation)void flushDiagnostics();});
    else if(!preserveOffline)void store?.clear().catch(storageFailure);
  }catch{storageFailure();}
  if(enabled&&typeof document!=='undefined')stopMonitoring=monitor();
}
export function diagnostic(kind:'client.request'|'client.lifecycle'|'client.frame'|'client.failure',values:Record<string,string|number>){
  if(version===null)return;
  device??=crypto.randomUUID();
  if(queue.length>=100)queue.shift();
  queue.push({id:crypto.randomUUID(),device,kind,at:Date.now(),consentVersion:version,values});
  void flushDiagnostics();
}
export async function flushDiagnostics(){
  if(busy||!queue.length||version===null)return;
  busy=true;const grant=generation;
  try{
    await ready;
    if(grant!==generation||version===null)return;
    const batch=queue.slice(0,100);
    try { if(scope)await getVault()?.save(scope,queue,retention); }catch{storageFailure();}
    if(grant!==generation)return;
    const response=await fetch('/api/context/events',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(batch),signal:AbortSignal.timeout(8000)});
    if(generation===grant){
      if([400,401,403,409].includes(response.status))configureDiagnostics(false,0);
      else if(response.ok){
        const ids=new Set(batch.map(row=>row.id));queue=queue.filter(row=>!ids.has(row.id));
        try { if(scope)await getVault()?.save(scope,queue,retention); }catch{storageFailure();}
      } else try { if(scope)await getVault()?.save(scope,queue,retention); }catch{storageFailure();}
    }
  }catch{
    // Persist observations that arrived while the failed request was pending.
    if(generation===grant&&scope)try{await getVault()?.save(scope,queue,retention);}catch{storageFailure();}
  }
  finally{busy=false;if(queue.length&&version!==null&&!retry)retry=setTimeout(()=>{retry=undefined;void flushDiagnostics();},15000);}
}
function monitor(){
  const consentTimer=setInterval(()=>void refreshDiagnostics(),60000);
  let raf=0,previous=0,start=performance.now(),frames=0,slow=0,max=0;
  const report=()=>{if(frames)diagnostic('client.frame',{frames,slowFrames:slow,maxGapMs:Math.min(max,60000),durationMs:Math.min(performance.now()-start,3600000)});frames=slow=max=0;start=performance.now();};
  const frame=(now:number)=>{if(previous){const gap=now-previous;frames++;if(gap>34)slow++;max=Math.max(max,gap);}previous=now;if(now-start>=10000)report();raf=requestAnimationFrame(frame);};
  const visibility=()=>{cancelAnimationFrame(raf);report();previous=0;diagnostic('client.lifecycle',{state:document.hidden?'hidden':'visible',platform:'web'});if(!document.hidden)raf=requestAnimationFrame(frame);};
  const error=()=>diagnostic('client.failure',{source:'javascript',fatal:0});
  const rejection=()=>diagnostic('client.failure',{source:'promise',fatal:0});
  document.addEventListener('visibilitychange',visibility);window.addEventListener('error',error);window.addEventListener('unhandledrejection',rejection);
  // Only aggregate gaps are collected: no stack traces, URLs or DOM contents.
  if(!document.hidden)raf=requestAnimationFrame(frame);
  return ()=>{clearInterval(consentTimer);cancelAnimationFrame(raf);document.removeEventListener('visibilitychange',visibility);window.removeEventListener('error',error);window.removeEventListener('unhandledrejection',rejection);};
}
export async function refreshDiagnostics(){
  const grant=generation;
  try{
    const response=await fetch('/api/context/status',{credentials:'same-origin',signal:AbortSignal.timeout(8000)});
    if(grant!==generation)return;
    if(!response.ok)return configureDiagnostics(false,0,scope,retention,![401,403].includes(response.status));
    const status=await response.json();
    if(grant!==generation)return;
    configureDiagnostics(browserDiagnosticsEnabled()&&!status.paused&&status.consent.diagnostics.sync,status.consent.diagnostics.version,status.workspace,status.consent.diagnostics.retentionDays);
  }catch{if(grant===generation)configureDiagnostics(false,0,scope,retention,true);}
}
