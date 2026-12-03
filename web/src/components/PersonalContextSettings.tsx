import {useEffect,useState} from 'react';
import {ContextTimeline} from './ContextTimeline';
import {useConfirm} from './ConfirmSheet';
import {configureDiagnostics,browserDiagnosticsEnabled,setBrowserDiagnostics,diagnosticStorageError} from '../lib/diagnostics';
type Consent={sync:boolean;ai:boolean;retentionDays:number;version:number};
type Status={workspace:string;paused:boolean;consent:Record<string,Consent>;events:number;lastSynced:number|null;deletionScope:string;devices?:{device:string;lastObserved:number;lastSynced:number;categories:string[]}[]};
const names:Record<string,string>={diagnostics:'Tiller diagnostics',activity:'Device activity',location:'Location',notifications:'Notification counts',health:'Health',home:'Home observations'};
export function PersonalContextSettings(){
  const [status,setStatus]=useState<Status|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [browserEnabled,setBrowserEnabled]=useState(browserDiagnosticsEnabled);
  const [timelineRevision,setTimelineRevision]=useState(0);
  const [confirm,confirmSheet]=useConfirm();
  const receive=(value:Status)=>{setStatus(value);configureDiagnostics(browserDiagnosticsEnabled()&&!value.paused&&value.consent.diagnostics.sync,value.consent.diagnostics.version,value.workspace,value.consent.diagnostics.retentionDays);};
  useEffect(()=>{let alive=true;void fetch('/api/context/status',{credentials:'same-origin'}).then(async r=>{
    if(!r.ok)throw Error('Context settings unavailable');return r.json();
  }).then(s=>{if(alive)receive(s);}).catch(e=>{if(alive)setError(e.message);});return()=>{alive=false;};},[]);
  async function update(route:string,body:unknown){
    setBusy(true);setError('');
    try{const r=await fetch('/api/context/'+route,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      const result=await r.json();if(!r.ok)throw Error(result.error||'Update failed');receive(result);
      if(route==='delete')setTimelineRevision(v=>v+1);
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  async function download(){
    setBusy(true);setError('');
    try{const r=await fetch('/api/context/export',{credentials:'same-origin'});if(!r.ok)throw Error('Export unavailable');
      const blob=new Blob([JSON.stringify(await r.json(),null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');
      a.href=url;a.download='tiller-personal-context.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  return <details className="list__group">
    <summary className="row">Personal data & diagnostics</summary>
    <p className="list__footnote">Private to this workspace. Collection starts off. Native collection requires opt-in on each device. OS permissions, sync and AI use are separate.</p>
    {error&&<p className="list__footnote" role="alert">{error}</p>}
    {diagnosticStorageError&&<p className="list__footnote" role="alert">{diagnosticStorageError}</p>}
    <p className="list__footnote">Browser diagnostics use an encrypted, bounded reload-recovery queue (up to 7 days). The browser manages its key; this does not protect against compromised same-origin scripts. Disabled or stale-consent data is not replayed.</p>
    {status&&<>
      <label className="row">Collect diagnostics in this browser tab<input type="checkbox" checked={browserEnabled} disabled={!status.consent.diagnostics.sync||status.paused} onChange={e=>{setBrowserDiagnostics(e.target.checked);setBrowserEnabled(e.target.checked);configureDiagnostics(e.target.checked&&!status.paused&&status.consent.diagnostics.sync,status.consent.diagnostics.version);}}/></label>
      <button className="row" disabled={busy} onClick={()=>void update('settings',{paused:!status.paused})}>{status.paused?'Resume permitted collection':'Pause all collection'}</button>
      {Object.entries(status.consent).map(([category,consent])=><div key={category}>
        <label className="row"><span className="row__main"><span className="row__title">{names[category]}</span><span className="row__sub">{category==='diagnostics'?'Content-free request timing, frame gaps and error counts':category==='home'?'Authorized home feed, while Home Watch is active':category==='health'?'Health-purpose integration not configured':'Requires an enabled native collector and device permission'}</span></span>
          <input type="checkbox" disabled={busy||category==='health'} checked={consent.sync} onChange={e=>void update('settings',{category,...consent,sync:e.target.checked,ai:false})} aria-label={'Sync '+names[category]}/></label>
        {category!=='health'&&<>
          <label className="row"><span className="row__main">Allow AI retrieval with /context in Hermes chat</span><input type="checkbox" disabled={busy||!consent.sync} checked={consent.ai} onChange={e=>void update('settings',{category,...consent,ai:e.target.checked})} aria-label={'AI access '+names[category]}/></label>
          <label className="row"><span className="row__main">Retention</span><select aria-label={names[category]+' retention'} value={consent.retentionDays} disabled={busy} onChange={e=>void update('settings',{category,...consent,retentionDays:Number(e.target.value)})}>{[1,7,14,30,90].map(days=><option key={days} value={days}>{days} days</option>)}</select></label>
        </>}
      </div>)}
      <p className="list__footnote">{status.events} stored observations · Last sync: {status.lastSynced?new Date(status.lastSynced).toLocaleString():'Never'}. Send /context (optionally followed by a category) to share up to 30 recent AI-permitted observations with the selected Hermes model. Shared evidence follows separate chat/provider retention. Service-managed encryption at rest is not end-to-end encryption.</p>
      <button className="row" disabled={busy} onClick={()=>void download()}>Export context data</button>
      <details className="list__group"><summary className="row">Source freshness</summary>
        <p className="list__footnote">Last observation and upload are separate. A recent upload can contain older data; missing samples do not prove inactivity.</p>
        {(status.devices??[]).map(device=><div className="row" key={device.device}><span className="row__main"><span className="row__title">{device.categories.join(', ')}</span><span className="row__sub">Observed {new Date(device.lastObserved).toLocaleString()} · Synced {new Date(device.lastSynced).toLocaleString()}</span><span className="row__sub">{device.device}</span></span></div>)}
        {!status.devices?.length&&<p className="list__footnote">No source has uploaded observations yet.</p>}
      </details>
      <ContextTimeline key={timelineRevision} onChanged={()=>{void fetch('/api/context/status',{credentials:'same-origin'}).then(r=>{if(!r.ok)throw Error();return r.json();}).then(receive).catch(()=>setError('Refresh status failed'));}}/>
      <button className="row" disabled={busy} onClick={async()=>{if(await confirm({title:'Delete context data?',body:'This workspace’s context observations are deleted and collection turns off. Chats and voice history are not deleted.',action:'Delete and turn off'}))void update('delete',{confirm:'delete-context'});}}>Delete context data & disable collection</button>
      <p className="list__footnote">{status.deletionScope}</p>
    </>}
    {confirmSheet}
  </details>;
}
