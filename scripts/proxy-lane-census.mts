/**
 * Which ai-proxy lanes answer a hermes-shaped request (a tool definition plus
 * reasoning effort on OpenAI-style ids) versus a bare completion.
 *
 * Usage: node --import tsx scripts/proxy-lane-census.mts [id-regex]
 * Read-only apart from one tiny completion per probe; 30 s per probe, three at
 * a time — an 8-way run on 2026-09-18 overloaded the proxy and produced 132
 * false timeouts, so keep the concurrency low or the numbers lie.
 *
 * 2026-09-18 result: `bedrock/us.anthropic.claude-opus-5` and the
 * `deepseek-v4.1-flash` pool lane pass chat; `oai/gpt-5.6-*` pass plain only
 * (the lane injects reasoning_effort and the provider refuses it with tools);
 * openrouter and anthropic pools were on cooldown. Full table:
 * docs/ops/proxy-lane-census-2026-09-18.txt
 */
import { probeProxyModel } from '../server/src/modelFallback.ts';

const base = process.env.TILLER_PROXY_URL ?? 'http://127.0.0.1:9090';
const pattern = process.argv[2] ?? '(gpt-6|gpt-5\\.6|gpt-5\\.5|claude-opus-5|claude-sonnet-5|claude-fable|deepseek-v4\\.1-flash|deepseek-v4-flash$|^ZHIPU/GLM-5\\.3$|kimi-k3$)';
const FAM = new RegExp(pattern, 'i');
const cat: any = await (await fetch(base + '/v1/models')).json();
const ids: string[] = cat.data.map((m: any) => m.id);
const pick = ids.filter((id) => FAM.test(id) && !/:batch$|-pro$|-mini$|nano|batch/i.test(id)).sort();
console.log(`proxy lane census: ${pick.length} of ${ids.length} ids, 30 s each, 3 at a time`);
const rows: { id: string; chat: any; plain: any }[] = [];
const queue = [...pick];
const t0 = Date.now();
async function worker() {
  while (queue.length) {
    const id = queue.shift()!;
    const chat = await probeProxyModel(base, id, fetch, 30000, Date.now, 'chat');
    const plain = chat.ok ? { ok: true, ms: 0, reason: '' } : await probeProxyModel(base, id, fetch, 30000, Date.now, 'plain');
    rows.push({ id, chat, plain });
    process.stdout.write('.');
  }
}
await Promise.all([worker(), worker(), worker()]);
console.log('\ndone in', ((Date.now() - t0) / 1000).toFixed(0), 's');
rows.sort((a, b) => Number(b.chat.ok) - Number(a.chat.ok) || Number(b.plain.ok) - Number(a.plain.ok) || a.id.localeCompare(b.id));
for (const r of rows) {
  const tail = r.chat.ok ? r.chat.ms + 'ms' : (r.chat.reason ?? '').slice(0, 80) + (r.plain.ok ? ' | plain ' + r.plain.ms + 'ms' : '');
  console.log(`${r.chat.ok ? 'CHAT ' : '  -  '} ${r.plain.ok ? 'PLAIN' : '  -  '}  ${r.id.padEnd(40)} ${tail}`);
}
console.log(`SUMMARY chat-ok=${rows.filter((r) => r.chat.ok).length} plain-only=${rows.filter((r) => !r.chat.ok && r.plain.ok).length} dead=${rows.filter((r) => !r.chat.ok && !r.plain.ok).length}`);
