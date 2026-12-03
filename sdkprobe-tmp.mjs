import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
const id = process.argv[2];
const needle = process.argv[3];
const msgs = await getSessionMessages(id);
console.log('count', msgs.length);
let hits = 0;
for (const [i, m] of msgs.entries()) {
  const s = JSON.stringify(m);
  if (s.includes(needle)) { hits++; console.log(i, m.type, s.slice(0, 600)); }
}
console.log('hits', hits);
const types = {};
for (const m of msgs) types[m.type] = (types[m.type] ?? 0) + 1;
console.log(types);
