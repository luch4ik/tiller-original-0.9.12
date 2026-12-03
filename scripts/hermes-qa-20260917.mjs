import { request, sessionToken } from './away-check.mjs';
const base = 'http://127.0.0.1:4173';
const rpc = async (method, params) => (await request(base, '/api/rpc', { method, params })).result;
const controller = new AbortController();
const events = [];
const stream = await fetch(base + '/api/events', { headers: { authorization: 'Bearer ' + sessionToken() }, signal: controller.signal });
if (!stream.ok) throw new Error('SSE HTTP ' + stream.status);
const pump = (async () => {
  let buffer = '';
  for await (const chunk of stream.body) {
    buffer += new TextDecoder().decode(chunk);
    const blocks = buffer.split(/\r?\n\r?\n/); buffer = blocks.pop();
    for (const block of blocks) {
      const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
      try { events.push({ at: Date.now(), ...JSON.parse(data) }); } catch {}
    }
  }
})().catch(() => {});
let threadId;
try {
  const thread = await rpc('thread/start', { engine: 'hermes' });
  threadId = thread.thread.id;
  console.log('QA thread ' + threadId);
  await rpc('thread/name/set', { threadId, name: 'Tiller QA 2026-09-17 — safe chat and tools' }).catch(()=>console.log('Thread rename unavailable; prompts are labeled QA'));
  const prompts = [
    ['short', 'Tiller QA test. Do not use tools or save memory. Reply with exactly: TILLER_QA_READY'],
    ['format', 'Tiller QA: no tools or memory. Show a heading, a 2-row Markdown table comparing tea and coffee, one short Python code block, and a one-sentence Hebrew summary. Keep under 120 words.'],
    ['tool', 'Tiller QA read-only tool test. Use your terminal tool to compute 17*23 with Python, then report the result. Do not read any files, environment variables or secrets. Do not modify files, memory, settings, or home devices.'],
  ];
  if (process.env.QA_EXTENDED === '1') prompts.splice(0, prompts.length,
    ['tool', 'Tiller QA read-only test. Run exactly python3 -c "print(17*23)" using your terminal tool. Report the result. No other commands, files, secrets, settings, memory or home actions.'],
    ['memory', 'Tiller QA authorized temporary memory test. Using only the memory tool: add the exact temporary entry TILLER_QA_20260917_TEMP=violet-otter; then replace it with TILLER_QA_20260917_TEMP=amber-otter; then remove that test entry. Preserve every other memory entry exactly. Do not use terminal or other tools. Report whether all three operations succeeded. This is test data, not a user preference.']
  );
  for (const [name, text] of prompts) {
    const start = Date.now(), offset = events.length;
    await rpc('turn/start', { threadId, input: [{type:'text',text,text_elements:[]}], clientUserMessageId:'qa-'+start });
    let done;
    const answered = new Set();
    while (Date.now()-start < 100000) {
      for (const e of events.slice(offset).filter(e=>e.params?.threadId===threadId && e.method==='tiller/approvalRequested')) {
        const a=e.params;
        if (answered.has(a.id)) continue;
        answered.add(a.id);
        const command=a.params?.command?.trim();
        const allowed = name==='tool' && command === 'python3 -c "print(17*23)"';
        await request(base, '/api/approvals/'+a.id, {decision:allowed?'approved':'denied'});
        console.log(JSON.stringify({approval:allowed?'approved-once':'denied',test:name}));
      }
      done = events.slice(offset).find(e=>e.params?.threadId===threadId && e.method==='turn/completed');
      if (done) break;
      await new Promise(r=>setTimeout(r,300));
    }
    const ours=events.slice(offset).filter(e=>e.params?.threadId===threadId);
    const first=ours.find(e=>e.method?.includes('agentMessage') && e.params?.delta);
    console.log(JSON.stringify({test:name,totalMs:Date.now()-start,firstTextMs:first?first.at-start:null,status:done?.params?.turn?.status??'timeout',error:done?.params?.turn?.error,events:[...new Set(ours.map(e=>e.method))]}));
    const transcript=await rpc('thread/resume',{threadId});
    console.log(JSON.stringify({test:name,turns:transcript.thread.turns}).slice(-14000));
    if (!done || done.params?.turn?.status!=='completed') { if(!done) await rpc('turn/interrupt',{threadId}).catch(()=>{}); break; }
  }
} finally { controller.abort(); await pump; }
