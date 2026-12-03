/** Browser-managed encryption, not E2EE or protection against same-origin JS.
 * One bounded outbox per tab survives reload. Expired/orphaned tab rows are
 * swept on open. Nothing is sent until current workspace consent is checked. */
export type DiagnosticEvent={id:string;device:string;kind:string;at:number;consentVersion:number;values:Record<string,string|number>};
type Sealed={iv:Uint8Array;bytes:ArrayBuffer;expires:number};
export async function sealDiagnostics(key:CryptoKey,scope:string,rows:DiagnosticEvent[],expires:number):Promise<Sealed>{
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const bytes=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(scope)},key,new TextEncoder().encode(JSON.stringify(rows.slice(-100))));
  return {iv,bytes,expires};
}
export async function openDiagnostics(key:CryptoKey,scope:string,sealed:Sealed,version:number,retentionDays:number,now=Date.now()){
  if(sealed.expires<=now)return [];
  const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(sealed.iv),additionalData:new TextEncoder().encode(scope)},key,sealed.bytes);
  const rows=JSON.parse(new TextDecoder().decode(bytes)) as DiagnosticEvent[];
  if(!Array.isArray(rows)||rows.length>100)throw Error('Invalid diagnostic outbox');
  return rows.filter(row=>row.consentVersion===version&&Number.isFinite(row.at)&&row.at>=now-retentionDays*86400000&&row.at<=now+300000);
}
function request<T>(value:IDBRequest<T>):Promise<T>{return new Promise((resolve,reject)=>{value.onsuccess=()=>resolve(value.result);value.onerror=()=>reject(value.error);});}
function complete(tx:IDBTransaction){return new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(tx.error??Error('Outbox transaction failed'));});}
export class DiagnosticVault {
  private serial:Promise<unknown>=Promise.resolve();
  private db?:Promise<IDBDatabase>;
  constructor(private tab:string){}
  private database(){
    return this.db??=new Promise<IDBDatabase>((resolve,reject)=>{
      const opening=indexedDB.open('tiller-diagnostics-v1',1);
      opening.onupgradeneeded=()=>{opening.result.createObjectStore('outboxes');opening.result.createObjectStore('keys');};
      opening.onerror=()=>reject(opening.error);opening.onblocked=()=>reject(Error('Outbox upgrade blocked'));
      opening.onsuccess=()=>resolve(opening.result);
    });
  }
  private async key(db:IDBDatabase){
    const generated=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const tx=db.transaction('keys','readwrite'),done=complete(tx),store=tx.objectStore('keys');
    const existing=await request(store.get('key')) as CryptoKey|undefined;
    if(!existing)store.put(generated,'key');await done;return existing??generated;
  }
  private run<T>(work:()=>Promise<T>):Promise<T>{const next=this.serial.then(work,work);this.serial=next.catch(()=>{});return next;}
  load(scope:string,version:number,retentionDays:number){return this.run(async()=>{
    const db=await this.database(),key=await this.key(db);
    const tx=db.transaction('outboxes','readwrite'),done=complete(tx),store=tx.objectStore('outboxes');
    const rows=await request(store.getAll()) as (Sealed&{tab:string})[];
    for(const row of rows)if(row.expires<=Date.now())store.delete(row.tab);
    // Keep at most 16 recent tab outboxes per origin.
    rows.sort((a,b)=>b.expires-a.expires).slice(16).forEach(row=>store.delete(row.tab));
    const sealed=rows.find(row=>row.tab===this.tab);await done;
    return sealed?openDiagnostics(key,scope,sealed,version,retentionDays):[];
  });}
  save(scope:string,rows:DiagnosticEvent[],retentionDays:number){return this.run(async()=>{
    const db=await this.database(),key=await this.key(db);
    const sealed=rows.length?await sealDiagnostics(key,scope,rows,Math.min(...rows.map(row=>row.at))+Math.min(retentionDays,7)*86400000):undefined;
    const tx=db.transaction('outboxes','readwrite'),done=complete(tx),store=tx.objectStore('outboxes');
    if(sealed)store.put({...sealed,tab:this.tab},this.tab);else store.delete(this.tab);
    await done;
  });}
  clear(){return this.run(async()=>{const db=await this.database(),tx=db.transaction('outboxes','readwrite'),done=complete(tx);tx.objectStore('outboxes').delete(this.tab);await done;});}
}
