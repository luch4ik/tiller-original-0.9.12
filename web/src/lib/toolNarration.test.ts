import test from 'node:test';
import assert from 'node:assert/strict';
import { createNarrationStore, fallbackNarration, narrationInput, narrationKey } from './toolNarration.js';

test('fallback describes preparation and tool return, never invented job success or raw arguments', () => {
  assert.equal(fallbackNarration({tool:'skill_view', status:'completed', arguments:{command:'private'}}).done, 'Skill guidance loaded');
  assert.equal(fallbackNarration({tool:'video_generate', status:'completed'}).done, 'Media tool returned');
  assert.equal(fallbackNarration({tool:'process', status:'completed'}).done, 'Background check returned');
  // Status lives in the row's glyph and result; the label only names the action.
  assert.equal(fallbackNarration({tool:'terminal', status:'declined'}).done, 'Ran a command');
  assert.equal(fallbackNarration({tool:'terminal', arguments:{command:'private'}}).doing, 'Running command');
  assert.doesNotMatch(JSON.stringify(fallbackNarration({tool:'terminal', arguments:{command:'private'}})), /private/);
  // An unknown tool is named by itself, not a generic "Tool finished".
  assert.equal(fallbackNarration({type:'mcpToolCall', tool:'mcp__home__lights_off', status:'completed'}).done, 'Used lights off');
});

test('fallback for commands and edits comes from the item itself', () => {
  assert.equal(fallbackNarration({type:'commandExecution', command:'npm test', status:'completed', exitCode:0}).done, 'Ran tests');
  assert.equal(fallbackNarration({type:'commandExecution', command:'git status', status:'inProgress'}).doing, 'Checking git status');
  assert.equal(fallbackNarration({type:'fileChange', changes:[{path:'web/src/App.tsx', kind:{type:'update'}}]}).done, 'Edited App.tsx');
  assert.equal(fallbackNarration({type:'fileChange', changes:[{path:'a/new.ts', kind:'add'}]}).done, 'Created new.ts');
  assert.equal(fallbackNarration({type:'fileChange', changes:[{path:'a', kind:'update'}, {path:'b', kind:'update'}]}).done, 'Edited 2 files');
});

test('peek never queues work; request does, once per status', () => {
  let scheduled = 0;
  const store = createNarrationStore(async () => ({}), 0, () => { scheduled++; return 1; });
  const input = narrationInput({ id: 'p', type: 'commandExecution', command: 'ls', status: 'completed' })!;
  assert.equal(store.peek(input), null);
  assert.equal(store.pending(), 0); assert.equal(scheduled, 0);
  store.request(input); store.request(input);
  assert.equal(store.pending(), 1); assert.equal(scheduled, 1);
});

test('clearing narration during an in-flight request wakes the new workspace queue',async()=>{
  let resolve!:(value:any)=>void;let tick!:()=>void;let count=0;
  const store=createNarrationStore(async()=>{count++;return new Promise(r=>{resolve=r;});},0,fn=>{tick=fn;return 1;});
  const item={id:'a',type:'commandExecution',command:'pwd',status:'completed'};
  store.get(item);tick();store.clear();store.get({...item,id:'b'});
  resolve({a:{doing:'Old workspace',done:''}});await new Promise(r=>setTimeout(r,0));
  tick();assert.equal(count,2);assert.equal(store.get(item),null);
  resolve({});await new Promise(r=>setTimeout(r,0));
});

test('tool items map to bounded narration inputs; running items send no output', () => {
  const cmd = narrationInput({ id: 'c1', type: 'commandExecution', command: ['rg', '-n', 'orb'], aggregatedOutput: 'web/src/x.ts:1', status: 'completed', exitCode: 0 })!;
  assert.deepEqual(cmd, { id: 'c1', type: 'commandExecution', tool: 'shell', args: 'rg -n orb', output: 'web/src/x.ts:1', status: 'completed' });
  const running = narrationInput({ id: 'c1', type: 'commandExecution', command: 'npm test', aggregatedOutput: 'partial', status: 'inProgress' })!;
  assert.equal(running.output, ''); assert.equal(running.status, 'running');
  assert.notEqual(narrationKey(cmd), narrationKey(running));
  const tool = narrationInput({ id: 't1', type: 'mcpToolCall', tool: 'web_search', arguments: '{"query":"dots"}', result: { content: [{ type: 'text', text: '3 hits' }] }, status: 'completed' })!;
  assert.equal(tool.tool, 'web_search'); assert.match(tool.args!, /dots/); assert.match(tool.output!, /3 hits/);
  const edit = narrationInput({ id: 'e1', type: 'fileChange', changes: [{ path: 'a/b.ts', kind: 'update' }], status: 'completed' })!;
  assert.equal(edit.args, 'update a/b.ts');
  assert.equal(narrationInput({ id: 'x', type: 'agentMessage' }), null);
  assert.equal(fallbackNarration({ id: 'c1', type: 'commandExecution', command: 'ls -la', status: 'inProgress' }).doing, 'Listing files');
  assert.equal(fallbackNarration({ id: 't', type: 'mcpToolCall', tool: 'web_search', arguments: '{"query":"dots"}', status: 'failed' }).done, 'Searched “dots”');
  assert.equal(fallbackNarration({ id: 't2', type: 'mcpToolCall', tool: 'web_search', status: 'completed' }).done, 'Search returned');
});

test('narration store batches, caches per status, keeps the old line while a new one loads, and retries after a lane failure', async () => {
  const calls: any[][] = []; let fail = false; let now=0;
  let tick: (() => void) | null = null;
  const schedule = (fn: () => void) => { tick = fn; return 1; };
  const store = createNarrationStore(async items => { calls.push(items); if (fail) throw Error('down'); return Object.fromEntries(items.map(i => [i.id, { doing: 'Doing ' + i.id + ' ' + i.status, done: i.status === 'completed' ? 'Done' : '' }])); }, 0, schedule,()=>now);
  const a = { id: 'a', type: 'commandExecution', command: 'ls', status: 'inProgress' };
  const b = { id: 'b', type: 'mcpToolCall', tool: 'x', arguments: '{}', status: 'completed', result: 'ok' };
  assert.equal(store.get(a), null); assert.equal(store.get(b), null); assert.equal(store.get(a), null);
  assert.equal(store.pending(), 2);
  await (tick as any)(); await new Promise(r => setTimeout(r, 0));
  assert.equal(calls.length, 1); assert.equal(calls[0].length, 2);
  assert.deepEqual(store.get(a), { doing: 'Doing a running', done: '' });
  // status change: old line stays while the completed one is requested
  const aDone = { ...a, status: 'completed', aggregatedOutput: 'x' };
  assert.deepEqual(store.get(aDone), { doing: 'Doing a running', done: '' }); assert.equal(store.pending(), 1);
  await (tick as any)(); await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(store.get(aDone), { doing: 'Doing a completed', done: 'Done' });
  // lane failure: nothing cached, and the item is asked again later
  fail = true; const c = { id: 'c', type: 'commandExecution', command: 'pwd', status: 'completed' };
  assert.equal(store.get(c), null); await (tick as any)(); await new Promise(r => setTimeout(r, 0));
  assert.equal(store.get(c), null); assert.equal(store.pending(), 0);
  now=30_001; store.get(c); assert.equal(store.pending(),1);
  fail = false; await (tick as any)(); await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(store.get(c), { doing: 'Doing c completed', done: 'Done' });
});
