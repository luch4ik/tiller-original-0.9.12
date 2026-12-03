// Exercise the instrumented adapter without restarting the serving Tiller.
import {readFileSync} from 'node:fs';
const env = readFileSync(process.env.HOME + '/.config/tiller/env', 'utf8');
for (const name of ['TILLER_HERMES_MODEL', 'TILLER_HERMES_PROVIDER', 'TILLER_HERMES_URL', 'TILLER_HERMES_KEY']) {
  const value = env.match(new RegExp('^' + name + '=(.*)$', 'm'))?.[1];
  if (value) process.env[name] = value.trim().replace(/^['"]|['"]$/g, '');
}
// Probe-specific persistence cannot overwrite the live model/archive registry.
process.env.TILLER_STATE_DIR = process.env.QA_STATE_DIR;
if (!process.env.TILLER_STATE_DIR) throw new Error('QA_STATE_DIR must be an isolated temporary directory');
const {HermesEngine} = await import('../server/src/hermes.ts');
const engine = new HermesEngine();
for (let sample = 1; sample <= 5; sample++) {
  const thread = await engine.startThread();
  const timings = [];
  let reply = '';
  let completed;
  const done = new Promise(resolve => {completed = resolve;});
  const listener = e => {
    if (e.params?.threadId !== thread.id) return;
    if (e.method === 'tiller/turnTiming') timings.push(e.params);
    if (e.method === 'item/agentMessage/delta') reply += e.params.delta;
    if (e.method === 'turn/completed') completed(e.params.turn);
  };
  engine.on('notification', listener);
  const timer = setTimeout(() => {void engine.interrupt(thread.id); completed({status:'timeout'});}, 90000);
  try {
    await engine.startTurn(thread.id, 'Tiller latency QA. Do not use tools or save memory. Reply with exactly: TILLER_LATENCY_OK', 'latency-' + Date.now());
    const result = await done;
    console.log(JSON.stringify({sample, threadId: thread.id, status: result.status, model: result.model, exactReply: reply.trim() === 'TILLER_LATENCY_OK', timings}));
    if (result.status !== 'completed') break;
  } finally {clearTimeout(timer); engine.off('notification', listener);}
}
