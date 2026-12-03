import {useEffect, useState} from 'react';
import {tr} from '../lib/i18n';
type Receipt={id:string;at:number;ended:boolean;count:number;exchanges?:{id:string;role:string;text:string}[]};
function SavedCall({call,threadId}:{call:Receipt;threadId:string}) {
  const [open,setOpen]=useState(false),[entries,setEntries]=useState<Receipt['exchanges']>(),[error,setError]=useState('');
  useEffect(()=>{
    if(!open||entries)return;
    const abort=new AbortController();setError('');
    void fetch('/api/realtime/history?threadId='+encodeURIComponent(threadId)+'&id='+call.id,{credentials:'same-origin',signal:abort.signal})
      .then(async r=>{if(!r.ok)throw Error();return r.json();})
      .then(body=>{if(!abort.signal.aborted)setEntries(body.call.exchanges);})
      .catch(()=>{if(!abort.signal.aborted)setError('Captions unavailable. Close and reopen to retry.');});
    return ()=>abort.abort();
  },[open,threadId,call.id,entries]);
  return <details open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>{new Date(call.at).toLocaleString()} · {call.count} {tr('captions')}{!call.ended?' · '+tr('interrupted or still open'):''}</summary>
    {open && <>{!entries && <p role="status">{tr(error||'Loading saved calls…')}</p>}
      <a href={'/api/realtime/history?threadId='+encodeURIComponent(threadId)+'&id='+call.id+'&export=1'} download>{tr('Export captions')}</a>
      {entries?.map(e=><p key={e.id} dir="auto"><strong>{e.role==='user'?tr('You'):tr('Tiller')}</strong>: {e.text}</p>)}
    </>}
  </details>;
}
/** Explicitly loaded, workspace-authorized durable captions; never fetched from another thread. */
export function VoiceHistory({threadId}:{threadId:string|null}) {
  const [open,setOpen]=useState(false), [calls,setCalls]=useState<Receipt[]>([]), [status,setStatus]=useState('');
  const [cursor,setCursor]=useState<string|null>(null),[after,setAfter]=useState<string|undefined>();
  useEffect(()=>{setOpen(false);setCalls([]);setStatus('');setCursor(null);setAfter(undefined);},[threadId]);
  useEffect(()=>{
    if(!open||!threadId)return;
    const abort=new AbortController(); setStatus('Loading saved calls…');
    void fetch('/api/realtime/history?threadId='+encodeURIComponent(threadId)+(after?'&after='+encodeURIComponent(after):''),{signal:abort.signal,credentials:'same-origin'})
      .then(async r=>{if(!r.ok)throw Error();return r.json();})
      .then(body=>{if(!abort.signal.aborted){setCalls(previous=>after ? [...new Map([...previous,...(body.calls??[])].map(call=>[call.id,call])).values()] : body.calls??[]);setCursor(body.nextCursor??null);setStatus(body.calls?.length?'':'No saved calls in this conversation.');}})
      .catch(()=>{if(!abort.signal.aborted)setStatus('Saved calls unavailable. Close and reopen to retry.');});
    return ()=>abort.abort();
  },[open,threadId,after]);
  if(!threadId?.startsWith('hermes-'))return null;
  return <details className="list__group" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className="row">{tr('Saved voice calls')}</summary>
    {open && <div className="voice-history">
      <p role="status">{tr(status)}</p>
      {calls.map(call=><SavedCall key={threadId+call.id} threadId={threadId} call={call} />)}
      {cursor && <button type="button" disabled={status==='Loading saved calls…'} onClick={()=>setAfter(cursor)}>{tr('Load older calls')}</button>}
    </div>}
  </details>;
}
