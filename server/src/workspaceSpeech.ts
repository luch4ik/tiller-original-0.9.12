import type {UploadStore} from './uploads.js';
const active = new WeakMap<UploadStore, number>();
export class SpeechError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Results are indexed within this workspace, never a shared temp directory. */
export async function workspaceSpeech(base: string, text: unknown, uploads: UploadStore, fetcher=fetch) {
  if(typeof text!=='string'||!text.trim()||text.length>3000)throw new SpeechError('Read-aloud accepts 1–3000 characters.',400);
  if((active.get(uploads)||0)>=2)throw new SpeechError('Read-aloud is busy. Please try again shortly.',429);
  active.set(uploads,(active.get(uploads)||0)+1);
  try {
  const r=await fetcher(base+'/v1/audio/speech',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},
    body:JSON.stringify({model:'sonic-2',input:text}),signal:AbortSignal.timeout(95000)});
  if(!r.ok)throw Error('Read-aloud provider unavailable. Please try again later.');
  const type=r.headers.get('content-type')?.split(';')[0];
  const extension=type==='audio/mpeg'?'mp3':type==='audio/wav'||type==='audio/x-wav'?'wav':type==='audio/ogg'?'ogg':null;
  if(!extension)throw Error('Read-aloud returned an invalid audio format.');
  let size=0;const chunks=[];
  if(!r.body)throw Error('Read-aloud returned no audio.');
  const reader=r.body.getReader();
  try { while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>10*1024*1024){await reader.cancel();throw Error('Read-aloud exceeded the audio limit.');}chunks.push(value);} }
  finally {reader.releaseLock();}
  if(size<200)throw Error('Read-aloud returned no audio.');
  return {...uploads.put(Buffer.concat(chunks),'speech.'+extension),model:'sonic-2'};
  } finally { active.set(uploads,(active.get(uploads)||1)-1); }
}
