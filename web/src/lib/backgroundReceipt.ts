export type BackgroundReceipt = {id:string;state:'finished'|'failed'|'interrupted';title:string;description:string;details:string};
/** Legacy durable receipts are recognized only by their complete machine header. */
export function backgroundReceipt(text:string):BackgroundReceipt|null {
  const match=/^\[Background job (proc_[a-f0-9]+)\]\n([^\n]+)(?:\n|$)/.exec(text);
  if(!match)return null;
  const status=match[2];
  const state=status.startsWith('Background process finished (exit 0).')?'finished':status.startsWith('Background process failed (exit ')?'failed':status.startsWith('Tracking was interrupted;')?'interrupted':null;
  if(!state)return null;
  return {id:match[1],state,
    title:state==='finished'?'Background step finished':state==='failed'?'Background step failed':'Tracking interrupted',
    description:state==='finished'?'The command has finished. Check its result below.':state==='failed'?'The command stopped with an error. It wasn’t restarted.':'Completion couldn’t be confirmed. The command wasn’t restarted.',
    details:text.slice(match[0].length).trim()};
}
