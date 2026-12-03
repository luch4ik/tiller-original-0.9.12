import { request, sessionToken } from './away-check.mjs';
const base = process.env.TILLER_URL || 'http://127.0.0.1:4173';
const rpc = async (method, params) => {
  const reply = await request(base, '/api/rpc', { method, params });
  if (reply.error) throw new Error('RPC failed: ' + method);
  return reply.result;
};
const abort = new AbortController();
const events = [];
const stream = await fetch(base + '/api/events', {headers: {authorization: 'Bearer ' + sessionToken()}, signal: abort.signal});
if (!stream.ok) throw new Error('SSE HTTP ' + stream.status);
const pump = (async () => {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of stream.body) {
    buffer += decoder.decode(chunk, {stream: true});
    const blocks = buffer.split(/\r?\n\r?\n/); buffer = blocks.pop();
    for (const block of blocks) {
      const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
      try { events.push({at: performance.now(), ...JSON.parse(data)}); } catch {}
    }
  }
})().catch(() => {});
try {
  for (let sample = 1; sample <= 5; sample++) {
    const created = performance.now();
    const {thread} = await rpc('thread/start', {engine: 'hermes', model: 'deepseek-v4.1-flash-expires-on-0910'});
    const threadId = thread.id;
    const start = performance.now();
    let done;
    try {
      await rpc('turn/start', {threadId, input: [{type: 'text', text: 'Tiller latency QA. Do not use tools or save memory. Reply with exactly: TILLER_LATENCY_OK', text_elements: []}], clientUserMessageId: 'latency-' + Date.now()});
      const acceptedMs = Math.round(performance.now() - start);
      while (performance.now() - start < 90000) {
        done = events.find(e => e.params?.threadId === threadId && e.method === 'turn/completed');
        if (done) break;
        await new Promise(r => setTimeout(r, 50));
      }
      const ours = events.filter(e => e.params?.threadId === threadId && e.at >= start);
      const first = ours.find(e => e.method === 'item/agentMessage/delta' && e.params.delta);
      console.log(JSON.stringify({route: base, sample, threadId, threadCreateMs: Math.round(start-created), acceptedMs, firstTextMs: first ? Math.round(first.at-start) : null, totalMs: done ? Math.round(done.at-start) : null, status: done?.params?.turn?.status ?? 'timeout', model: done?.params?.turn?.model, exactReply: ours.filter(e=>e.method==='item/agentMessage/delta').map(e=>e.params.delta).join('').trim()==='TILLER_LATENCY_OK', timing: ours.filter(e=>e.method==='tiller/turnTiming').map(e=>e.params)}));
      if (done?.params?.turn?.status !== 'completed') break;
    } finally {
      if (!done) await rpc('turn/interrupt', {threadId}).catch(() => {});
    }
  }
} finally {abort.abort(); await pump;}
