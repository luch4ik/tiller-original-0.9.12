import {useState} from 'react';
import {useConfirm} from './ConfirmSheet';
type Row={id:string;device:string;kind:string;at:number;values:Record<string,number|string>};
export function ContextTimeline({onChanged}:{onChanged:()=>void}){
  const [rows,setRows]=useState<Row[]>([]),[cursor,setCursor]=useState<string|null>(null),[category,setCategory]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[opened,setOpened]=useState(false);
  const [confirm,confirmSheet]=useConfirm();
  async function load(more=false){
    setBusy(true);setError('');
    try{
      const response=await fetch('/api/context/timeline',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:JSON.stringify({limit:25,...(category?{category}:{}),...(more&&cursor?{cursor}:{})})});
      if(!response.ok)throw Error('Timeline unavailable');const page=await response.json();
      setRows(old=>more?[...old,...page.events]:page.events);setCursor(page.nextCursor);setOpened(true);
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  async function remove(row:Row){
    if(!await confirm({title:'Delete this observation?',body:'Copies already shared into a chat or with a provider are not removed.',action:'Delete'}))return;
    setBusy(true);
    try{
      const response=await fetch('/api/context/remove',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:JSON.stringify({id:row.id,device:row.device})});
      if(!response.ok)throw Error('Deletion failed');setRows(old=>old.filter(e=>e.id!==row.id||e.device!==row.device));onChanged();
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  return <section aria-label="Personal timeline">
    <label className="row">Source<select disabled={busy} value={category} onChange={e=>{setCategory(e.target.value);setCursor(null);setRows([]);setOpened(false);}}>{['','diagnostics','activity','location','notifications','home'].map(c=><option key={c} value={c}>{c||'All sources'}</option>)}</select></label>
    <button className="row" disabled={busy} onClick={()=>void load()}>Load recent observations</button>
    {error&&<p role="alert">{error}</p>}
    {opened&&!rows.length&&<p className="list__footnote">No observations in this category. Missing data is not proof of inactivity.</p>}
    {rows.map(row=><article className="list__group" key={row.device+':'+row.id}>
      <p className="list__footnote"><time dateTime={new Date(row.at).toISOString()}>{new Date(row.at).toLocaleString()}</time> · {row.kind}</p>
      <dl>{Object.entries(row.values).map(([key,value])=><div className="row" key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}</dl>
      <details><summary>Evidence ID</summary><p className="list__footnote">{row.device} / {row.id}</p></details>
      <button className="row" disabled={busy} onClick={()=>void remove(row)}>Delete observation</button>
    </article>)}
    {cursor&&<button className="row" disabled={busy} onClick={()=>void load(true)}>Load older observations</button>}
    {confirmSheet}
  </section>;
}
