import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
export type VoiceExchange = {id:string; role:'user'|'assistant'; text:string};
type Receipt = {id:string; threadId:string; at:number; ended:boolean; exchanges:VoiceExchange[]};
/** Canonical voice receipts. No bearer token is persisted. */
export class VoiceJournal {
  private index = new Map<string, Map<string, {id:string;at:number;ended:boolean;count:number}>>();
  constructor(private directory:string) {
    mkdirSync(directory,{recursive:true,mode:0o700});
    // Reconstruct once on startup, not a full directory scan on every request.
    for (const name of readdirSync(directory)) {
      if (!/^[a-f0-9]{64}[.]json$/.test(name)) continue;
      try { const row:Receipt = JSON.parse(readFileSync(path.join(directory,name),'utf8'));
        if (row.id+'.json' === name && Array.isArray(row.exchanges)) this.indexRow(row);
      } catch { /* retain damaged records for recovery */ }
    }
  }
  private indexRow(row:Receipt) {
    let rows=this.index.get(row.threadId);
    if(!rows) this.index.set(row.threadId,rows=new Map());
    rows.set(row.id,{id:row.id,at:row.at,ended:row.ended,count:row.exchanges.length});
  }
  private id(token:string) { return createHash('sha256').update(token).digest('hex'); }
  private file(token:string) { return path.join(this.directory,this.id(token)+'.json'); }
  private save(file:string,row:Receipt) {
    writeFileSync(file+'.tmp',JSON.stringify(row),{mode:0o600});
    renameSync(file+'.tmp',file);
    this.indexRow(row);
  }
  create(token:string,threadId:string) { this.save(this.file(token),{id:this.id(token),threadId,at:Date.now(),ended:false,exchanges:[]}); }
  read(token:string):Receipt|undefined {
    try { return JSON.parse(readFileSync(this.file(token),'utf8')); } catch { return undefined; }
  }
  append(token:string,entry:VoiceExchange) {
    const file=this.file(token);
    const row:Receipt=JSON.parse(readFileSync(file,'utf8'));
    const previous=row.exchanges.find(e=>e.id===entry.id);
    if(previous) { if(previous.role!==entry.role||previous.text!==entry.text) throw Error('Exchange ID reused'); return; }
    if(row.exchanges.length>=400) throw Error('Voice history limit reached');
    row.exchanges.push(entry); this.save(file,row);
  }
  end(token:string) {
    const file=this.file(token); const row:Receipt=JSON.parse(readFileSync(file,'utf8'));
    row.ended=true; this.save(file,row);
  }
  page(threadId:string, after?:string, limit=25) {
    const rows=[...(this.index.get(threadId)?.values() ?? [])].sort((a,b)=>b.at-a.at || b.id.localeCompare(a.id));
    const position=after ? rows.findIndex(row=>row.id===after) : -1;
    if(after && position<0) throw Error('Invalid history cursor');
    const start=position+1, size=Math.min(50,Math.max(1,limit));
    const calls=rows.slice(start,start+size);
    return {calls,nextCursor:start+size<rows.length ? calls.at(-1)!.id : null};
  }
  detail(threadId:string,id:string):Receipt|undefined {
    if(!/^[a-f0-9]{64}$/.test(id) || !this.index.get(threadId)?.has(id))return;
    try { const row:Receipt=JSON.parse(readFileSync(path.join(this.directory,id+'.json'),'utf8'));
      return row.threadId===threadId ? row : undefined;
    } catch { return; }
  }
  history(threadId:string):Receipt[] {
    return this.page(threadId,undefined,50).calls.flatMap(row=>this.detail(threadId,row.id) ?? []);
  }
}
