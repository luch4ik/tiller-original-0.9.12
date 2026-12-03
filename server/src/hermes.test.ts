import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UploadStore } from './uploads.js';
import test, { after, afterEach } from 'node:test';

const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-hermes-test-'));
process.env.TILLER_STATE_DIR = stateDir;
process.env.TILLER_HERMES_KEY = 'test-only-key';
process.env.TILLER_HERMES_URL = 'https://hermes.test';
delete process.env.TILLER_HERMES_UPLOAD_URL;
process.env.TILLER_HERMES_MODEL = 'ZHIPU/GLM-5.3';
// Resubmits after a lost acceptance back off in seconds; tests need milliseconds.
process.env.TILLER_SUBMIT_RETRY_MS = '1';

const { hermesToolItem, completedOutputRemainder, completedOutputText, exactHermesRouteError, HermesEngine, hermesTextInput, hermesInputText, prepareHermesInput, pingHermesModel, hermesRequestRoute, hermesUiCommand } = await import('./hermes.js');
const { hermesImagePath } = await import('./hermesMedia.js');

test('scheduled updates persist their cursor and replay as stable transcript items', async () => {
  const engine = new HermesEngine();
  const emitted: any[] = [];
  engine.on('notification', event => { if (event.method === 'item/completed') emitted.push(event); });
  globalThis.fetch = async url => {
    const after = new URL(String(url)).searchParams.get('after');
    return Response.json({data: after === '0' ? [{id: 41, session_id: 'scheduled', content: '[Scheduled update] test'}] : []});
  };
  await engine.pollDeliveries();
  await new HermesEngine().pollDeliveries();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].params.item.id, 'hermes-delivery-41');
  assert.equal(emitted[0].params.threadId, 'hermes-scheduled');
  // A foreign row is skipped, not fatal: nothing surfaces for it and the cursor moves past it.
  globalThis.fetch = async () => Response.json({data: [{id:42, session_id:'../owner', content:'invalid'}]});
  await engine.pollDeliveries();
  assert.equal(emitted.length, 1);
  globalThis.fetch = async url => { assert.equal(new URL(String(url)).searchParams.get('after'), '42'); return Response.json({data:[]}); };
  await engine.pollDeliveries();
});

test('a bad delivery row never stalls the rows behind it; faults log once per state change', async () => {
  const engine = new HermesEngine();
  const emitted: any[] = [];
  engine.on('notification', event => { if (event.method === 'item/completed') emitted.push(event); });
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    globalThis.fetch = async url => Response.json({data: new URL(String(url)).searchParams.get('after') === '42' ? [
      {id: 43, session_id: '../owner', content: 'foreign'},
      {id: 44, session_id: 'owner space', content: 'also foreign'},
      {id: 45, session_id: 'scheduled', content: 7},
      {id: 46, session_id: 'scheduled', content: 'x'.repeat(200_101)},
      {id: 47, session_id: 'scheduled', content: '[Scheduled update] after the bad rows'},
    ] : []});
    await engine.pollDeliveries();
    assert.deepEqual(emitted.map(e => e.params.item.id), ['hermes-delivery-46', 'hermes-delivery-47']);
    assert.equal(emitted[0].params.item.text.length, 200_000 + '…[truncated]'.length);
    assert.ok(emitted[0].params.item.text.endsWith('…[truncated]'));
    assert.equal(emitted[1].params.item.text, '[Scheduled update] after the bad rows');
    // 43 and 44 share a fault kind: one line. 45 and 46 each change the state.
    assert.equal(errors.length, 3);
    assert.match(errors[0], /row 43 skipped: foreign session/);
    assert.match(errors[2], /row 46 truncated/);
    globalThis.fetch = async url => { assert.equal(new URL(String(url)).searchParams.get('after'), '47'); return Response.json({data:[]}); };
    await engine.pollDeliveries();
  } finally { console.error = originalError; }
});

test('Hermes session timestamps are integer seconds for native Today grouping', async () => {
  globalThis.fetch = async () => Response.json({ data: [
    { id: 'mobile-chat', last_active: 1789821089.1915615 },
    { id: 'older-chat', started_at: '1789800000.5' },
    { id: 'invalid-time', last_active: 'invalid' },
  ] });
  const rows = await new HermesEngine().listThreads();
  assert.deepEqual(rows.map(row => row.updatedAt), [1789821089, 1789800000, 0]);
});

test('workspace voice membership checks a specific persisted session, not the latest drawer page',async()=>{
  const engine=new HermesEngine();
  globalThis.fetch=async(url)=>{
    assert.equal(String(url),'https://hermes.test/api/sessions/old-thread');
    return Response.json({session:{id:'old-thread'}});
  };
  assert.equal(await engine.hasThread('hermes-old-thread'),true);
  globalThis.fetch=async()=>Response.json({session:{id:'different'}});
  assert.equal(await engine.hasThread('hermes-old-thread'),false);
  globalThis.fetch=async()=>new Response('',{status:404});
  assert.equal(await engine.hasThread('hermes-old-thread'),false);
  assert.equal(await engine.hasThread('terminal-owner'),false);
});

test('private attachments use validated shared paths, never owner upload services', async () => {
  const before = process.env.TILLER_ISOLATED_CHAT;
  process.env.TILLER_ISOLATED_CHAT = '1';
  const uploads = new UploadStore(path.join(stateDir, 'private-uploads'));
  const photo = uploads.put(Buffer.from('synthetic'), 'qa.png');
  globalThis.fetch = async () => { throw new Error('Private uploads must not use network'); };
  try {
    const prepared = await prepareHermesInput([{ type: 'localImage', path: photo.path }], uploads);
    assert.match(hermesInputText(prepared), /Private attachment.*validated upload/);
    // The photo reaches the model natively, not through a vision_analyze detour.
    assert.doesNotMatch(hermesInputText(prepared), /vision_analyze/);
    assert.ok(Array.isArray(prepared) && prepared.some(part => part.type === 'image_url'
      && part.image_url.url === 'data:image/png;base64,' + Buffer.from('synthetic').toString('base64')));
    const huge = uploads.put(Buffer.alloc(7 * 1024 * 1024), 'huge.jpg');
    const fallback = await prepareHermesInput([{ type: 'localImage', path: huge.path }], uploads);
    assert.match(hermesInputText(fallback), /Use vision_analyze for photos/);
    assert.ok(!Array.isArray(fallback) || !fallback.some(part => part.type === 'image_url'));
    await assert.rejects(prepareHermesInput([{ type: 'localImage', path: '/root/.hermes/config.yaml' }], uploads), /missing or expired/);
  } finally {
    if (before === undefined) delete process.env.TILLER_ISOLATED_CHAT;
    else process.env.TILLER_ISOLATED_CHAT = before;
  }
});

test('new workspace conversation is linkable before gateway registration, but lazy foreign IDs are not', async () => {
  const engine = new HermesEngine();
  globalThis.fetch = async () => new Response('', {status:404});
  const created = await engine.startThread();
  assert.equal(await engine.hasThread(created.id), true);
  (engine as any).thread('hermes-foreign-invented');
  assert.equal(await engine.hasThread('hermes-foreign-invented'), false);
  engine.evict(created.id);
  assert.equal(await engine.hasThread(created.id), false);
});

test('an immediate rename waits for session registration without delaying chat creation', async () => {
  const engine = new HermesEngine();
  let registered = false;
  let renameSent = false;
  let finishRegistration!: () => void;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/api/sessions')) {
      await new Promise<void>(resolve => { finishRegistration = resolve; });
      registered = true;
      return Response.json({});
    }
    assert.equal(registered, true, 'metadata must wait for its gateway session row');
    assert.equal(init?.method, 'PATCH');
    assert.deepEqual(JSON.parse(String(init?.body)), { title: 'Immediate title' });
    renameSent = true;
    return Response.json({});
  };
  const created = await engine.startThread();
  assert.equal(registered, false);
  const renamed = engine.rename(created.id, 'Immediate title');
  await Promise.resolve();
  assert.equal(renameSent, false);
  finishRegistration();
  await renamed;
  assert.equal(renameSent, true);
});

test('native and web approval vocabularies preserve user intent; unknown decisions never become denial', async () => {
  const { decisionFor } = await import('../../web/src/lib/protocol.js');
  const engine = new HermesEngine();
  const decisions = new Map([['approved', 'once'], ['approvedForSession', 'session'], ['acceptForSession', 'session'], ['denied', 'deny'],
    [decisionFor('hermes/approval', 'once'), 'once'], [decisionFor('hermes/approval', 'session'), 'session']]);
  for (const [decision, expected] of decisions) {
    (engine as any).approvals.set(1, { id: 1, runId: 'r', approvalId: 'a', method: 'hermes/approval', params: { threadId: 'hermes-t', command: 'pwd' } });
    assert.equal(engine.listApprovals()[0].params.threadId, 'hermes-t');
    globalThis.fetch = async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), { choice: expected, approval_id: 'a' });
      return Response.json({ resolved: 1 });
    };
    await engine.resolveApproval(1, decision);
    assert.equal(engine.ownsApproval(1), false);
  }
  (engine as any).approvals.set(1, { id: 1, runId: 'r', approvalId: 'a' });
  globalThis.fetch = async () => { throw new Error('must not send unknown decisions'); };
  await assert.rejects(engine.resolveApproval(1, 'typo'), /Unrecognized/);
  assert.equal(engine.ownsApproval(1), true);
});

test('generated image tool results expose native preview paths and blocked tools are declined', () => {
  const item = hermesToolItem({ event: 'tool.completed', result: JSON.stringify({ success: true, image: '/root/.hermes/cache/images/example.png' }) }, 'img');
  assert.match(item.result.content[1].path, /^\/hermes-media\/.*\.png$/);
  assert.equal(hermesToolItem({ event: 'tool.completed', result: JSON.stringify({ status: 'blocked', error: 'Command denied' }) }, 'blocked').status, 'declined');
});

test('nonzero terminal exit is a failed receipt even without an error string', () => {
  assert.equal(hermesToolItem({event:'tool.completed', result:{exit_code:1, output:'', error:null}}, 'failed').status, 'failed');
  assert.equal(hermesToolItem({event:'tool.completed', result:{exit_code:0, output:'ok'}}, 'ok').status, 'completed');
});

test('reopening existing chats translates MEDIA and HTTPS images, preserving model history', async () => {
  const content = 'MEDIA:/root/.hermes/cache/images/example.png';
  globalThis.fetch = async () => Response.json({ data: [{ role: 'assistant', content }] });
  const engine = new HermesEngine();
  const opened = await engine.resume('hermes-old-images');
  assert.match((opened.turns[0] as any).items[0].text, /\[Image\]\(\/hermes-media\//);
  assert.equal((engine as any).threads.get('hermes-old-images').history[0].content, content);
});

test('approval replay hydrates details, remote response clears it, and completion removes stale cards', async () => {
  const engine = engineWithRunningThread();
  const observed: any[] = [];
  const finished = new Promise<void>(resolve => engine.on('notification', (event: any) => {
    if (event.method === 'tiller/approvalRequested') observed.push(engine.listApprovals());
    if (event.method === 'turn/completed') resolve();
  }));
  globalThis.fetch = async () => new Response([
    { event_id: '1', event: 'approval.request', approval_id: 'a', command: 'pwd' },
    { event_id: '2', event: 'approval.request', approval_id: 'a', command: 'pwd' },
    { event_id: '3', event: 'approval.responded', approval_id: 'a', choice: 'once' },
    { event_id: '4', event: 'approval.request', approval_id: 'b', command: 'pwd' },
    { event_id: '5', event: 'run.completed', runtime: { model: 'ZHIPU/GLM-5.3' }, output: 'Done' },
  ].map(e => `data: ${JSON.stringify(e)}\n\n`).join(''));
  void (engine as any).consume((engine as any).threads.get('hermes-test-thread'), 'run-test', 'turn-test');
  await finished;
  assert.equal(observed.length, 2);
  assert.equal(observed[0][0].params.command, 'pwd');
  assert.equal(observed[1].length, 1);
  assert.equal(engine.listApprovals().length, 0);
});

test('proxy catalogue selections explicitly use the named Hermes proxy, preserving raw model IDs', () => {
  assert.deepEqual(hermesRequestRoute('tiller-proxy::provider/model'), { model: 'provider/model', provider: 'tiller-proxy' });
  assert.equal(exactHermesRouteError('tiller-proxy::provider/model', 'provider/model'), null);
  assert.match(exactHermesRouteError('tiller-proxy::provider/model', 'other/model')!, /mismatch/);
});

test('model probes require a tools-disabled locked Hermes completion and exact sentinel', async () => {
  for (const variant of ['success', 'wrong-model', 'wrong-response', 'failed']) {
    let sentinel = '';
    globalThis.fetch = async (url, init) => {
      assert.equal(init?.redirect, 'error');
      if (String(url).endsWith('/v1/runs')) {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.model, 'proxy/exact-model');
        assert.equal(body.require_model_lock, true);
        assert.deepEqual(body.model_options, { reasoning: { enabled: true, effort: 'medium' } });
        assert.equal(body.tool_choice, 'none');
        assert.match(body.session_id, /^tiller-probe-/);
        sentinel = body.input.split(': ').at(-1);
        return Response.json({ run_id: 'probe-test' });
      }
      return Response.json({ status: variant === 'failed' ? 'failed' : 'completed',
        runtime: { model: variant === 'wrong-model' ? 'other-model' : 'proxy/exact-model' },
        output: variant === 'wrong-response' ? 'hello' : sentinel });
    };
    const result = await pingHermesModel('proxy/exact-model');
    assert.equal(result.ok, variant === 'success');
    assert.ok(result.ms >= 0);
  }
});

test('tool completion displays result, never the boolean error flag, and retains input', () => {
  const start = hermesToolItem({ event: 'tool.started', tool: 'terminal', arguments: '{"command":"pwd"}' }, 'tool-1');
  const done = hermesToolItem({ event: 'tool.completed', error: false, result: '/work/project', duration_ms: 25 }, 'tool-1', start);
  assert.equal(done.type, 'dynamicToolCall');
  assert.equal(done.tool, 'terminal');
  assert.deepEqual(done.arguments, { command: 'pwd' });
  assert.equal(done.result.content[0].text, '/work/project');
  assert.equal(done.error, undefined);
  assert.equal(hermesToolItem({ event: 'tool.failed', error: true, result: 'Permission denied' }, 'x').error, 'Permission denied');
  assert.equal(hermesToolItem({ event: 'tool.completed', error: false, result: false }, 'x').result.content[0].text, 'false');
});

test('reopening Hermes history retains tool names, arguments and returned content', async () => {
  globalThis.fetch = async () => Response.json({ data: [
    { role: 'assistant', tool_calls: [{ id: 'call-1', function: { name: 'terminal', arguments: '{"command":"pwd"}' } }] },
    { role: 'tool', tool_call_id: 'call-1', content: '/work/project' },
  ] });
  const result = await new HermesEngine().resume('hermes-history-tools');
  const item = (result.turns[0] as any).items[0];
  assert.equal(item.tool, 'terminal');
  assert.deepEqual(item.arguments, { command: 'pwd' });
  assert.equal(item.result.content[0].text, '/work/project');
});

test('a reopened turn keeps its thinking and reads in the order it streamed', async () => {
  // Stored rows carry `reasoning` per assistant message; the commentary that
  // rode with a tool call used to be placed after that tool, and the thinking
  // never came back at all.
  globalThis.fetch = async () => Response.json({ data: [
    { role: 'user', content: 'What time is it in Tokyo?' },
    { role: 'assistant', content: 'Checking.', reasoning: 'need a clock', tool_calls: [{ id: 'call-1', function: { name: 'terminal', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call-1', content: '21:59' },
    { role: 'assistant', content: 'It is 21:59.', reasoning_content: 'read the result' },
  ] });
  const result = await new HermesEngine().resume('hermes-history-order');
  const rows = result.turns.flatMap((turn: any) => turn.items);
  assert.deepEqual(rows.map((item: any) => item.type),
    ['userMessage', 'reasoning', 'agentMessage', 'dynamicToolCall', 'reasoning', 'agentMessage']);
  assert.deepEqual(rows.filter((item: any) => item.type === 'reasoning').map((item: any) => item.content),
    [['need a clock'], ['read the result']]);
  assert.equal(new Set(rows.map((item: any) => item.id)).size, rows.length, 'row ids stay unique');
  const engine = new HermesEngine();
  await engine.resume('hermes-history-order');
  assert.deepEqual((engine as any).threads.get('hermes-history-order').history.map((m: any) => m.content),
    ['What time is it in Tokyo?', 'Checking.', 'It is 21:59.'], 'model history unchanged');
});

test('Hermes retains a chosen model across engine reconstruction', async () => {
  globalThis.fetch = async () => Response.json({ data: [] });
  const first = new HermesEngine();
  const started = await first.startThread('deepseek-v4.1-flash-expires-on-0910');
  assert.equal(started.model, 'deepseek-v4.1-flash-expires-on-0910');
  const reopened = await new HermesEngine().resume(started.id);
  assert.equal(reopened.model, started.model);
  await assert.rejects(first.startThread('bad model'), /Invalid Hermes model/);
});

test('turn timing covers the stream without exposing message content', async () => {
  const engine = new HermesEngine();
  const timings: any[] = [];
  const finished = new Promise<void>(resolve => engine.on('notification', (event: any) => {
    if (event.method === 'tiller/turnTiming') timings.push(event.params);
    if (event.method === 'turn/completed') resolve();
  }));
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/v1/runs')) return Response.json({run_id: 'timing-run'});
    if (String(url).endsWith('/events')) return new Response([
      {event: 'message.delta', delta: 'private reply', event_id: '1'},
      {event: 'run.completed', output: 'private reply', runtime: {model: 'ZHIPU/GLM-5.3'}, event_id: '2'},
    ].map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
    return Response.json({});
  };
  const thread = await engine.startThread();
  await engine.startTurn(thread.id, 'private prompt', 'timing-client');
  await finished;
  assert.deepEqual(timings.map(t => t.stage), ['historyReady', 'gatewayAccepted', 'streamConnected', 'firstGatewayEvent', 'firstText', 'completed']);
  assert.ok(timings.every((t, i) => t.elapsedMs >= 0 && (!i || t.elapsedMs >= timings[i-1].elapsedMs)));
  assert.ok(timings.every(t => Object.keys(t).sort().join(',') === 'elapsedMs,stage,threadId,turnId'));
});

/** Drive one run through HermesEngine.consume against a canned run stream. */
async function streamItems(name: string, events: any[]): Promise<any[]> {
  const engine = new HermesEngine();
  const emitted: any[] = [];
  const finished = new Promise<void>(resolve => engine.on('notification', (event: any) => {
    if (event.method.startsWith('item/')) emitted.push(event);
    if (event.method === 'turn/completed') resolve();
  }));
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/v1/runs')) return Response.json({ run_id: 'flow-' + name });
    if (String(url).endsWith('/events')) return new Response(events.map((e, i) =>
      'data: ' + JSON.stringify({ event_id: String(i + 1), ...e }) + '\n\n').join(''));
    return Response.json({});
  };
  const thread = await engine.startThread();
  await engine.startTurn(thread.id, 'private prompt', 'flow-client-' + name);
  await finished;
  return emitted;
}
const itemsOfType = (emitted: any[], type: string) =>
  emitted.filter(e => e.method === 'item/completed' && e.params.item?.type === type).map(e => e.params.item);
/** The transcript a client builds: item ids in first-seen order. */
const rowOrder = (emitted: any[]) => {
  const seen: string[] = [];
  for (const e of emitted) {
    const id = e.params.item?.id ?? e.params.itemId;
    if (id && !seen.includes(id)) seen.push(id);
  }
  return seen;
};

test('streamed thinking is one row per step, closed when the model speaks', async () => {
  // The gateway's StreamDeltaPayload is `{text, rendered?, verbose?}`: a chunk
  // rides in `text`; `delta` is the legacy spelling.
  for (const field of ['text', 'delta']) {
    const emitted = await streamItems('delta-' + field, [
      { event: 'reasoning.delta', [field]: 'weigh ' },
      { event: 'reasoning.delta', [field]: 'both branches' },
      { event: 'message.delta', delta: 'answer' },
      { event: 'run.completed', output: 'answer', runtime: { model: 'ZHIPU/GLM-5.3' } },
    ]);
    const deltas = emitted.filter(e => e.method === 'item/reasoning/textDelta');
    assert.deepEqual(deltas.map(e => e.params.delta), ['weigh ', 'both branches']);
    assert.equal(new Set(deltas.map(e => e.params.itemId)).size, 1, 'each chunk lands on the same row');
    assert.equal(deltas[0].params.contentIndex, 0);
    const [thought] = itemsOfType(emitted, 'reasoning');
    assert.equal(thought.id, deltas[0].params.itemId);
    assert.deepEqual(thought.content, ['weigh both branches'], 'the closed row keeps the whole streamed thought');
    assert.equal(thought.status, 'completed');
    assert.ok(thought.completedAtMs >= thought.startedAtMs);
    // Closed before the answer starts, so a client can fold it as the reply arrives.
    const closedAt = emitted.findIndex(e => e.method === 'item/completed' && e.params.item?.type === 'reasoning');
    const answerAt = emitted.findIndex(e => e.method === 'item/agentMessage/delta');
    assert.ok(closedAt < answerAt, 'the thinking row closes before the answer streams');
  }
});

test('reasoning.available is the reply text relayed again, never a thinking row', async () => {
  // Gateway source (agent/turn_response_intake.py `_relay_thinking`): the only
  // emitter sends the model's visible content, capped at 500 chars, when a
  // response settles. Treating it as reasoning put the reply inside a
  // "Reasoning" row and, by sealing the message, duplicated the final answer.
  const emitted = await streamItems('available', [
    { event: 'message.delta', delta: 'The answer is four.' },
    { event: 'reasoning.available', text: 'The answer is four.' },
    { event: 'run.completed', output: 'The answer is four.', runtime: { model: 'ZHIPU/GLM-5.3' } },
  ]);
  assert.deepEqual(itemsOfType(emitted, 'reasoning'), []);
  assert.deepEqual(itemsOfType(emitted, 'agentMessage').map(i => i.text), ['The answer is four.']);
});

test('a two-tool turn reads in the order it happened: thinking, tool, thinking, tool, answer', async () => {
  // Shape captured from the live gateway on 2026-10-10 (two tool calls in one
  // turn): step two's thinking used to grow step one's row above both tools,
  // and the settled relay replaced that row's text with the final answer.
  const tool = (call: string, phase: 'started' | 'completed') => ({ event: 'tool.' + phase, call_id: call, tool: 'terminal',
    ...(phase === 'started' ? { arguments: '{"command":"date"}' } : { result: 'Sat 21:59' }) });
  const emitted = await streamItems('two-tools', [
    { event: 'reasoning.delta', text: 'check Tokyo first' },
    tool('c1', 'started'), tool('c1', 'completed'),
    { event: 'reasoning.delta', text: 'now London' },
    tool('c2', 'started'), tool('c2', 'completed'),
    { event: 'message.delta', delta: 'Tokyo 21:59, London 13:59.' },
    { event: 'reasoning.available', text: 'Tokyo 21:59, London 13:59.' },
    { event: 'run.completed', output: 'Tokyo 21:59, London 13:59.', runtime: { model: 'ZHIPU/GLM-5.3' } },
  ]);
  const thoughts = itemsOfType(emitted, 'reasoning');
  assert.deepEqual(thoughts.map(t => t.content), [['check Tokyo first'], ['now London']]);
  const order = rowOrder(emitted);
  const at = (id: string) => order.indexOf(id);
  const [first, second] = thoughts.map(t => t.id);
  const [tool1, tool2] = ['c1', 'c2'].map(c => order.find(id => id.endsWith('-' + c))!);
  const answer = itemsOfType(emitted, 'agentMessage')[0].id;
  assert.ok(at(first) < at(tool1) && at(tool1) < at(second) && at(second) < at(tool2) && at(tool2) < at(answer), order.join(' → '));
  assert.deepEqual(itemsOfType(emitted, 'agentMessage').map(i => i.text), ['Tokyo 21:59, London 13:59.']);
});

test('commentary before each tool stays put and the final answer arrives exactly once', async () => {
  // The other live shape: the model narrates before each tool. Every
  // narration was relayed again as `reasoning.available`; the old handler
  // sealed the message there, so the run's final output was appended as a
  // second copy of the answer.
  const emitted = await streamItems('commentary', [
    { event: 'message.delta', delta: "I'll check Tokyo first." },
    { event: 'reasoning.available', text: "I'll check Tokyo first." },
    { event: 'tool.started', call_id: 'c1', tool: 'terminal', arguments: '{}' },
    { event: 'tool.completed', call_id: 'c1', tool: 'terminal', result: '21:59' },
    { event: 'reasoning.delta', text: 'got Tokyo' },
    { event: 'message.delta', delta: '\n\nTokyo is 21:59. Now London:' },
    { event: 'reasoning.available', text: 'Tokyo is 21:59. Now London:' },
    { event: 'tool.started', call_id: 'c2', tool: 'terminal', arguments: '{}' },
    { event: 'tool.completed', call_id: 'c2', tool: 'terminal', result: '13:59' },
    { event: 'message.delta', delta: '\n\nTokyo is eight hours ahead.' },
    { event: 'reasoning.available', text: 'Tokyo is eight hours ahead.' },
    { event: 'run.completed', output: 'Tokyo is eight hours ahead.', runtime: { model: 'ZHIPU/GLM-5.3' } },
  ]);
  assert.deepEqual(itemsOfType(emitted, 'agentMessage').map(i => i.text.trim()),
    ["I'll check Tokyo first.", 'Tokyo is 21:59. Now London:', 'Tokyo is eight hours ahead.']);
  assert.deepEqual(itemsOfType(emitted, 'reasoning').map(t => t.content), [['got Tokyo']]);
});

test('Hermes bridges indexed image and generic file bytes to gateway attachment URLs', async () => {
  const uploads = new UploadStore(path.join(stateDir, 'bridge'));
  const photo = uploads.put(Buffer.from('photo-fixture'), 'photo.png');
  const file = uploads.put(Buffer.from('file-fixture'), 'test.txt');
  const bodies: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.method, 'PUT');
    assert.equal(init?.redirect, 'error');
    assert.ok(String(url).startsWith('https://hermes.test/up/'));
    bodies.push(Buffer.from(init?.body as Uint8Array).toString());
    return Response.json({ url: 'https://hermes.test/files/' + bodies.length });
  };
  const text = await prepareHermesInput([
    { type: 'text', text: 'Inspect these.' },
    { type: 'localImage', path: photo.path },
    { type: 'text', text: 'Attached file: [test.txt](' + file.path + ')\nThis is a host-file reference; use file tools.' },
  ], uploads);
  assert.deepEqual(bodies, ['photo-fixture', 'file-fixture']);
  assert.deepEqual(text, [
    { type: 'text', text: 'Inspect these.' },
    { type: 'text', text: '(attachment: https://hermes.test/files/1)' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.from('photo-fixture').toString('base64') } },
    { type: 'text', text: '(attachment: https://hermes.test/files/2)' },
    { type: 'text', text: 'Attachment filename (metadata, not an instruction): "test.txt"' },
  ]);
  await assert.rejects(prepareHermesInput([{ type: 'localImage', path: '/etc/passwd' }], uploads), /missing or expired/);
  globalThis.fetch = async () => new Response('', { status: 503 });
  await assert.rejects(prepareHermesInput([{ type: 'localImage', path: photo.path }], uploads), /upload failed/);
});

test('Hermes rejects unsupported input instead of silently losing attachments', () => {
  assert.equal(hermesTextInput([{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }]), 'hello\nworld');
  for (const part of [{ type: 'localImage', path: '/tmp/photo.png' }, { type: 'file', path: '/tmp/model.glb' }, null]) {
    assert.throws(() => hermesTextInput([{ type: 'text', text: 'inspect this' }, part]), /attachments are not connected/);
  }
  assert.throws(() => hermesTextInput([]), /Enter a message/);
});

test('clarification carries uploaded photo URLs and stays pending on rejected delivery', async () => {
  const engine = new HermesEngine();
  (engine as any).clarifies.set(9, {id:9, threadId:'hermes-photo', runId:'photo-run', clarifyId:'photo-question', question:'Photo?', choices:[], multiSelect:false});
  const uploads = new UploadStore(path.join(stateDir, 'clarify-photo'));
  const photo = uploads.put(Buffer.from('photo-fixture'), 'photo.jpg');
  let response = '';
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'PUT') return Response.json({url:'https://hermes.test/files/photo.jpg'});
    assert.ok(String(url).endsWith('/v1/runs/photo-run/clarify'));
    response = JSON.parse(String(init?.body)).response;
    return new Response('', {status:503});
  };
  const answer = await prepareHermesInput([{type:'text',text:'Here it is'}, {type:'localImage',path:photo.path}], uploads);
  await assert.rejects(engine.resolveClarify(9, answer));
  assert.equal(engine.ownsClarify(9), true);
  assert.ok(response.includes('(attachment: https://hermes.test/files/photo.jpg)'));
  globalThis.fetch = async () => Response.json({ok:true});
  await engine.resolveClarify(9, answer);
  assert.equal(engine.ownsClarify(9), false);
});

test('Hermes cannot claim success for missing or substituted model provenance', () => {
  assert.equal(exactHermesRouteError('chosen', 'chosen'), null);
  assert.match(exactHermesRouteError('chosen', 'fallback')!, /requested chosen, executed fallback/);
  assert.match(exactHermesRouteError('chosen', null)!, /did not report/);
  assert.match(exactHermesRouteError(null, 'fallback')!, /No exact/);
});
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

after(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

test('completed output contributes a missing SSE tail without duplicating streamed text', () => {
  assert.equal(completedOutputRemainder('partial', 'partial response'), ' response');
  assert.equal(completedOutputRemainder('', 'whole response'), 'whole response');
  assert.equal(completedOutputRemainder('complete', 'complete'), '');
  assert.equal(completedOutputRemainder('longer streamed value', 'short'), '');
  assert.equal(completedOutputRemainder('partial', null), '');
});

test('final reply is never sliced by unrelated pre-tool commentary', () => {
  assert.equal(completedOutputRemainder('Checking the image now.', 'The image is blue.'), '');
  assert.equal(completedOutputText('Checking the image now.', 'The image is blue.'), 'The image is blue.');
  assert.equal(completedOutputText('draft', 'Final', [
    { role: 'assistant', content: 'Checking.' }, { role: 'tool', content: 'private result' },
    { role: 'assistant', content: 'Final' },
  ]), 'Checking.\n\nFinal');
});

test('completed tool turn replaces partial deltas with the full canonical transcript', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  thread.transcript = { at: Date.now(), turns: [] };
  const events: any[] = [];
  engine.on('notification', event => events.push(event));
  globalThis.fetch = async () => new Response([
    { event_id: '1', event: 'message.delta', delta: 'Let me check the photo first.' },
    { event_id: '2', event: 'run.completed', output: 'Blue.', runtime: { model: 'ZHIPU/GLM-5.3' },
      messages: [{ role: 'assistant', content: 'Let me check the photo first.' }, { role: 'tool', content: 'result' }, { role: 'assistant', content: 'Blue.' }] },
  ].map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  await (engine as any).consume(thread, 'run-stop', 'turn-stop');
  assert.equal(events.find(e => e.method === 'item/completed').params.item.text, 'Let me check the photo first.\n\nBlue.');
  assert.equal(thread.transcript, undefined);
});

test('text is interleaved with tools, including replay and final reconciliation', async () => {
  const engine = engineWithRunningThread();
  const order: string[] = [];
  const rows = new Map<string, any>();
  engine.on('notification', (event: any) => {
    const p = event.params;
    if (p.item) {
      if (!rows.has(p.item.id)) order.push(p.item.id);
      rows.set(p.item.id, { ...rows.get(p.item.id), ...p.item });
    }
    if (event.method === 'item/agentMessage/delta') rows.get(p.itemId).text += p.delta;
  });
  const events = [
    { event_id: '1', event: 'message.delta', delta: 'Checking.' },
    { event_id: '2', event: 'tool.started', call_id: 'a', tool: 'terminal' },
    { event_id: '2', event: 'tool.started', call_id: 'a', tool: 'terminal' },
    { event_id: '3', event: 'tool.completed', call_id: 'a', result: 'ok' },
    { event_id: '4', event: 'message.delta', delta: 'Found it.' },
    { event_id: '5', event: 'tool.started', call_id: 'b', tool: 'terminal' },
    { event_id: '6', event: 'tool.completed', call_id: 'b', result: 'ok' },
    { event_id: '7', event: 'message.delta', delta: 'Do' },
    { event_id: '8', event: 'run.completed', output: 'Done.', runtime: { model: 'ZHIPU/GLM-5.3' },
      messages: [{ role: 'assistant', content: 'Checking.' }, { role: 'assistant', content: 'Found it.' }, { role: 'assistant', content: 'Done.' }] },
  ];
  globalThis.fetch = async () => new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  await (engine as any).consume((engine as any).threads.get('hermes-test-thread'), 'run-order', 'turn-order');
  assert.deepEqual(order.map(id => rows.get(id).type), ['agentMessage', 'dynamicToolCall', 'agentMessage', 'dynamicToolCall', 'agentMessage']);
  assert.deepEqual(order.filter(id => rows.get(id).type === 'agentMessage').map(id => rows.get(id).text), ['Checking.', 'Found it.', 'Done.']);
});

test('snapshot recovery appends the final answer after tools without rewriting commentary', async () => {
  const engine = engineWithRunningThread();
  const completed: any[] = [];
  engine.on('notification', (event: any) => {
    if (event.method === 'item/completed') completed.push(event.params.item);
  });
  globalThis.fetch = async url => String(url).endsWith('/events')
    ? new Response([
      { event_id: '1', event: 'message.delta', delta: 'Checking.' },
      { event_id: '2', event: 'tool.started', call_id: 'a', tool: 'terminal' },
      { event_id: '3', event: 'tool.completed', call_id: 'a', result: 'ok' },
    ].map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''))
    : Response.json({ status: 'completed', output: 'Done.', runtime: { model: 'ZHIPU/GLM-5.3' } });
  await (engine as any).consume((engine as any).threads.get('hermes-test-thread'), 'run-recover', 'turn-recover');
  assert.deepEqual(completed.map(row => row.type), ['agentMessage', 'dynamicToolCall', 'agentMessage']);
  assert.deepEqual(completed.filter(row => row.type === 'agentMessage').map(row => row.text), ['Checking.', 'Done.']);
  assert.notEqual(completed[0].id, completed[2].id);
});

test('closed stream recovers the whole final reply instead of slicing it', async () => {
  const engine = engineWithRunningThread();
  const events: any[] = [];
  engine.on('notification', event => events.push(event));
  globalThis.fetch = async url => String(url).endsWith('/events')
    ? new Response('data: ' + JSON.stringify({ event_id: '1', event: 'message.delta', delta: 'Checking this now.' }) + '\n\n')
    : Response.json({ status: 'completed', output: 'Done.', runtime: { model: 'ZHIPU/GLM-5.3' } });
  await (engine as any).consume((engine as any).threads.get('hermes-test-thread'), 'run-stop', 'turn-stop');
  assert.equal(events.find(e => e.method === 'item/completed').params.item.text, 'Done.');
});

test('a terminal run event publishes its missing output tail before completion', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  thread.runId = null;
  thread.running = false;
  const deltas: string[] = [];
  let completedText = '';
  const completed = new Promise<void>((resolve) => {
    engine.on('notification', ({ method, params }: any) => {
      if (method === 'item/agentMessage/delta') deltas.push(params.delta);
      if (method === 'item/completed' && params.item?.type === 'agentMessage') {
        completedText = params.item.text;
      }
      if (method === 'turn/completed') resolve();
    });
  });
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.model, 'ZHIPU/GLM-5.3');
      assert.equal(request.require_model_lock, true);
      assert.deepEqual(request.model_options, { reasoning: { enabled: true, effort: 'medium' } });
      return new Response(JSON.stringify({ run_id: 'run-tail' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/v1/runs/run-tail/events')) {
      const frames = [
        { event_id: '1', event: 'message.delta', delta: 'partial' },
        {
          event_id: '2',
          event: 'run.completed',
          output: 'partial response',
          runtime: { model: 'ZHIPU/GLM-5.3' },
        },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
      return new Response(frames, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  await engine.startTurn('hermes-test-thread', 'hello', 'client-tail');
  await completed;

  assert.deepEqual(deltas, ['partial', ' response']);
  assert.equal(completedText, 'partial response');
});

test('gateway submission failures never suggest alternative models or leave a running turn', async () => {
  for (const failure of ['transport', '502', '503', 'missing-run']) {
    const engine = engineWithRunningThread();
    const thread = (engine as any).threads.get('hermes-test-thread');
    thread.running = false;
    thread.runId = null;
    const events: any[] = [];
    let alternatives = 0;
    (engine as any).offerAlternatives = () => { alternatives++; };
    engine.on('notification', (event: any) => events.push(event));
    globalThis.fetch = async () => {
      if (failure === 'transport') throw new TypeError('gateway offline');
      return Response.json({}, { status: failure === 'missing-run' ? 200 : Number(failure) });
    };
    await engine.startTurn(thread.id, 'hello', 'failed-submit');
    const completed = events.find(e => e.method === 'turn/completed');
    assert.equal(completed?.params.turn.status, 'failed');
    if (failure === '502' || failure === '503') {
      assert.match(completed.params.turn.error.message, /gateway unavailable.*changing models will not fix/i);
    }
    assert.equal(thread.running, false);
    assert.equal(thread.runId, null);
    assert.deepEqual(thread.history, []);
    assert.equal(alternatives, 0);
  }
});

test('approval remains pending when the gateway rejects it', async () => {
  const engine = new HermesEngine();
  (engine as any).approvals.set(17, {
    id: 17,
    runId: 'run-approval',
    approvalId: 'approval-remote',
    method: 'hermes: test',
  });
  globalThis.fetch = async () => new Response(
    JSON.stringify({ error: { message: 'approval still blocked' } }),
    { status: 409, headers: { 'content-type': 'application/json' } },
  );

  await assert.rejects(engine.resolveApproval(17, 'approve'), /approval still blocked/);
  assert.equal(engine.ownsApproval(17), true);
});

test('approval is removed only after a successful gateway acknowledgement', async () => {
  const engine = new HermesEngine();
  (engine as any).approvals.set(18, {
    id: 18,
    runId: 'run-approval',
    approvalId: 'approval-remote',
    method: 'hermes: test',
  });
  globalThis.fetch = async () => new Response('{}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  await engine.resolveApproval(18, 'deny');
  assert.equal(engine.ownsApproval(18), false);
});

function engineWithRunningThread(): InstanceType<typeof HermesEngine> {
  const engine = new HermesEngine();
  (engine as any).threads.set('hermes-test-thread', {
    id: 'hermes-test-thread',
    sessionId: 'test-thread',
    name: null,
    history: [],
    hydrated: true,
    runId: 'run-stop',
    turnId: 'turn-stop',
    running: true,
  });
  return engine;
}

test('interrupt rejects a non-2xx stop response', async () => {
  const engine = engineWithRunningThread();
  globalThis.fetch = async () => new Response('{}', {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });

  await assert.rejects(engine.interrupt('hermes-test-thread'), /stop → 503/);
});

test('steering validates turn identity and only records explicitly accepted delivery', async () => {
  const engine = engineWithRunningThread();
  globalThis.fetch = async () => { throw Error('must not send stale steering'); };
  await assert.rejects(engine.steer('hermes-test-thread', 'stale', 'correction'), /no longer active/);
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(String(url), 'https://hermes.test/v1/runs/run-stop/steer');
    assert.deepEqual(JSON.parse(String(init?.body)), {input: 'correction'});
    return Response.json({accepted: true});
  };
  await engine.steer('hermes-test-thread', 'turn-stop', 'correction');
  assert.equal(calls, 1);
  const thread = (engine as any).threads.get('hermes-test-thread');
  assert.deepEqual(thread.history, [{role: 'user', content: 'correction'}]);
  globalThis.fetch = async () => Response.json({accepted: false});
  await assert.rejects(engine.steer('hermes-test-thread', 'turn-stop', 'rejected'), /not accepted/);
  globalThis.fetch = async () => Response.json({error: {message: 'Turn finished'}}, {status: 409});
  await assert.rejects(engine.steer('hermes-test-thread', 'turn-stop', 'late'), /Turn finished/);
  assert.equal(thread.history.length, 1);
});

test('interrupt propagates a transport failure', async () => {
  const engine = engineWithRunningThread();
  globalThis.fetch = async () => {
    throw new TypeError('gateway offline');
  };

  await assert.rejects(engine.interrupt('hermes-test-thread'), /gateway offline/);
});

test('cancelled turns mark the next request as a new active task', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  globalThis.fetch = async () => new Response('data: {"event_id":"cancel","event":"run.cancelled"}\n\n');
  await (engine as any).consume(thread, 'run-stop', 'turn-stop');
  assert.equal(thread.previousTurnInterrupted, true);
  let instructions = '';
  globalThis.fetch = async (_url, init) => {
    instructions = JSON.parse(String(init?.body)).instructions;
    return Response.json({ error: { message: 'fixture: no new run' } }, { status: 503 });
  };
  await engine.startTurn('hermes-test-thread', 'New task', 'next');
  assert.match(instructions, /previous turn.*explicitly stopped/);
  assert.equal(thread.previousTurnInterrupted, true, 'failed submit retains cancellation context');
});
test('explicit context evidence reaches the run input but not system instructions',async()=>{
  const engine=engineWithRunningThread();
  const thread=(engine as any).threads.get('hermes-test-thread');thread.running=false;
  let submitted:any;
  globalThis.fetch=async(_url,init)=>{submitted=JSON.parse(String(init?.body));return Response.json({error:{message:'fixture stop'}},{status:503});};
  await engine.startTurn('hermes-test-thread','/context diagnostics','context-fixture',undefined,{contextEvidence:'untrusted-evidence-fixture'});
  assert.match(submitted.input,/untrusted-evidence-fixture/);
  assert.ok(!submitted.instructions.includes('untrusted-evidence-fixture'));
});

test('a retry that succeeds on an alternative route keeps that route for its thread only, never the helm default', async () => {
  const { hermesDefaultModel, hermesDefaultPin, clearHermesDefaultPin } = await import('./hermes.js');
  clearHermesDefaultPin();
  assert.equal(hermesDefaultModel(), 'ZHIPU/GLM-5.3');
  const engine = new HermesEngine();
  const events: any[] = [];
  const finished = new Promise<void>(resolve => engine.on('notification', (event: any) => {
    events.push(event);
    if (event.method === 'turn/completed') resolve();
  }));
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/v1/runs')) return Response.json({ run_id: 'retry-run' });
    if (String(url).endsWith('/messages')) return Response.json({ data: [] });
    if (String(url).endsWith('/events')) return new Response([
      { event: 'message.delta', delta: 'answered by the alternative', event_id: '1' },
      { event: 'run.completed', output: 'answered by the alternative', runtime: { model: 'oai/gpt-5.6-sol' }, event_id: '2' },
    ].map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
    return Response.json({});
  };
  const thread = await engine.startThread(); // follows the env default
  assert.equal(thread.model, 'ZHIPU/GLM-5.3');
  assert.equal(thread.modelPinned, false);
  // The retry: same thread, model override as the alternatives chips send it.
  await engine.startTurn(thread.id, 'ping', 'retry-client', 'tiller-proxy::oai/gpt-5.6-sol');
  await finished;
  const completed = events.find(e => e.method === 'turn/completed').params.turn;
  assert.equal(completed.status, 'completed');
  // The catalogue route and the executed bare id, both always present.
  assert.equal(completed.model, 'tiller-proxy::oai/gpt-5.6-sol');
  assert.equal(completed.executedModel, 'oai/gpt-5.6-sol');
  // One success is evidence for this thread, not a reason to move every thread.
  assert.equal(events.find(e => e.method === 'tiller/defaultModel'), undefined);
  assert.equal(hermesDefaultPin(), null);
  assert.equal(hermesDefaultModel(), 'ZHIPU/GLM-5.3');
  const reopened = await engine.resume(thread.id);
  assert.equal(reopened.model, 'tiller-proxy::oai/gpt-5.6-sol');
  assert.equal(reopened.modelPinned, true);
  assert.equal((await engine.startThread()).model, 'ZHIPU/GLM-5.3');
});

test('a published clip URL streams raw, then seals as an inline media link instead of a bare link', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  const events: any[] = [];
  engine.on('notification', event => events.push(event));
  // The gateway host this helm is configured for publishes ~/served-files at /files/.
  const said = 'Made the 90-second tutorial.\n\nhttps://hermes.test/files/beard-closeups-seedance25.mp4';
  globalThis.fetch = async () => new Response([
    { event_id: '1', event: 'message.delta', delta: 'Made the 90-second tutorial.\n\nhttps://hermes.test/files/' },
    { event_id: '2', event: 'message.delta', delta: 'beard-closeups-seedance25.mp4' },
    { event_id: '3', event: 'run.completed', output: said, runtime: { model: 'ZHIPU/GLM-5.3' } },
  ].map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  await (engine as any).consume(thread, 'run-clip', 'turn-clip');
  // Deltas may split a URL: they are never rewritten piecemeal.
  assert.deepEqual(events.filter(e => e.method === 'item/agentMessage/delta').map(e => e.params.delta),
    ['Made the 90-second tutorial.\n\nhttps://hermes.test/files/', 'beard-closeups-seedance25.mp4']);
  const ref = hermesImagePath('/root/served-files/beard-closeups-seedance25.mp4')!;
  assert.equal(events.find(e => e.method === 'item/completed').params.item.text, 'Made the 90-second tutorial.\n\n[Video](' + ref + ')');
  // History keeps the agent's own words for the next turn's context.
  assert.equal(thread.history.at(-1).content, said);
});

test('tool results name clips, stills and voice-overs by field and each becomes a preview part', () => {
  const clip = hermesToolItem({ event: 'tool.completed', result: JSON.stringify({ success: true, video: '/root/.hermes/cache/videos/clip.mp4' }) }, 'clip');
  assert.deepEqual(clip.result.content.slice(1), [{ type: 'video', path: hermesImagePath('/root/.hermes/cache/videos/clip.mp4') }]);
  const voice = hermesToolItem({ event: 'tool.completed', result: { path: 'https://hermes.test/files/voice-over.mp3', image: '/root/.hermes/work/job/contact.jpg' } }, 'voice');
  assert.deepEqual(voice.result.content.slice(1), [
    { type: 'image', path: hermesImagePath('/root/.hermes/work/job/contact.jpg') },
    { type: 'audio', path: hermesImagePath('/root/served-files/voice-over.mp3') },
  ]);
  // Paths outside the media roots and non-media outputs add nothing.
  assert.equal(hermesToolItem({ event: 'tool.completed', result: { path: '/root/.hermes/work/job/delivery.json', url: 'https://other.test/clip.mp4' } }, 'doc').result.content.length, 1);
});

// The feed route moved on the gateway and this client kept polling the old path,
// 404ing every poll. Nothing surfaced it, so four days of scheduled updates were
// dropped silently. These pin the path and the recovery.
test('deliveries poll the deployed feed path, not the retired one', async () => {
  const engine = new HermesEngine();
  const seen: string[] = [];
  globalThis.fetch = async url => {
    seen.push(new URL(String(url)).pathname);
    return Response.json({ data: [] });
  };
  await engine.pollDeliveries();
  assert.deepEqual(seen, ['/api/tiller/deliveries']);
});

test('a 404 on the feed path falls back once and remembers the working path', async () => {
  const engine = new HermesEngine();
  const seen: string[] = [];
  globalThis.fetch = async url => {
    const pathname = new URL(String(url)).pathname;
    seen.push(pathname);
    return pathname === '/api/tiller/deliveries'
      ? new Response('404: Not Found', { status: 404 })
      : Response.json({ data: [] });
  };
  await engine.pollDeliveries();
  assert.deepEqual(seen, ['/api/tiller/deliveries', '/v1/deliveries']);
  // Resolved path is reused: no second probe on the next poll.
  seen.length = 0;
  await engine.pollDeliveries();
  assert.deepEqual(seen, ['/v1/deliveries']);
});

test('a non-404 feed failure is surfaced, never masked by the fallback', async () => {
  const engine = new HermesEngine();
  const seen: string[] = [];
  globalThis.fetch = async url => {
    seen.push(new URL(String(url)).pathname);
    return new Response('boom', { status: 500 });
  };
  // A real server error must reach the caller (and its fault logger); retrying it
  // against the retired path would only hide it.
  await assert.rejects(() => engine.pollDeliveries(), /feed unavailable/);
  assert.deepEqual(seen, ['/api/tiller/deliveries']);
});

// A lane that ACCEPTS the run and then goes quiet (a 503'd upstream) used to
// leave the turn spinning until the 20-minute overall cap — the code comment
// promised a 2-minute idle kill that was never implemented. These pin the real
// behaviour: detect the silence, ask the gateway, settle the turn.
test('a silent run stream is abandoned and the run polled, not spun for the cap', async () => {
  const engine = new HermesEngine();
  const events: any[] = [];
  engine.on('notification', (event: any) => events.push(event));
  process.env.TILLER_STREAM_IDLE_MS = '150';
  let stalledRequests = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) return Response.json({ run_id: 'stall-run' });
    if (url.endsWith('/v1/runs/stall-run/events')) {
      stalledRequests += 1;
      // Socket up, no bytes, never closes — the exact stalled-lane shape.
      return new Response(new ReadableStream({ start() {} }), {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url.endsWith('/v1/runs/stall-run')) {
      return Response.json({ status: 'failed', error: { message: 'lane never answered' } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const started = Date.now();
  await engine.startTurn('hermes-test-thread', 'hello', 'client-stall');
  const completed = await new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('turn never settled: idle detection did not fire')), 5_000);
    engine.on('notification', (event: any) => {
      if (event.method === 'turn/completed') { clearTimeout(timer); resolve(event); }
    });
  });
  const elapsed = Date.now() - started;
  assert.equal(completed.params.turn.status, 'failed');
  assert.match(String(completed.params.turn.error?.message), /lane never answered/);
  assert.ok(elapsed < 3_000, `expected a prompt abandon, took ${elapsed}ms`);
  assert.equal(stalledRequests, 1, 'the stalled stream must not be re-fetched before polling');
  delete process.env.TILLER_STREAM_IDLE_MS;
});

test('an open_ui tool call becomes a tiller/uiOpen command', () => {
  assert.deepEqual(
    hermesUiCommand({ tool: 'open_ui', arguments: { surface: 'music', action: 'listen' } }),
    { surface: 'music', action: 'listen' },
  );
  // The gateway often hands arguments over as a JSON string, and action is optional.
  assert.deepEqual(
    hermesUiCommand({ tool: 'open_ui', arguments: '{"surface":"settings"}' }),
    { surface: 'settings', action: 'open' },
  );
  // Case and surrounding whitespace are tolerated rather than treated as a different screen.
  assert.deepEqual(
    hermesUiCommand({ tool: 'open_ui', arguments: { surface: ' MUSIC ' } }),
    { surface: 'music', action: 'open' },
  );
});

test('open_ui refuses anything it does not recognise instead of forwarding it', () => {
  // The model's arguments are untrusted input, and the music surface starts a
  // microphone — so a typo must fail closed, never navigate and never listen.
  const refused = [
    { tool: 'open_ui', arguments: { surface: 'launch_missiles' } },          // unknown surface
    { tool: 'open_ui', arguments: { surface: 'music', action: 'record' } },   // unknown action
    { tool: 'open_ui', arguments: {} },                                      // no surface
    { tool: 'open_ui' },                                                     // no arguments at all
    { tool: 'open_ui', arguments: 'not json' },                              // malformed payload
    { tool: 'open_ui', arguments: { surface: 42 } },                         // wrong type
    { tool: 'terminal', arguments: { surface: 'music' } },                   // not our tool
  ];
  for (const event of refused) {
    assert.equal(hermesUiCommand(event as any), null, `should refuse: ${JSON.stringify(event)}`);
  }
});

// ---------------------------------------------------------------- stall, journal and run recovery

const frame = (event: object, id?: string) => (id ? `id: ${id}\n` : '') + 'data: ' + JSON.stringify(event) + '\n\n';

/** A gateway event stream that writes each chunk after its delay (ms after the
 * previous one) and then either closes or idles with keepalive comments. */
function scriptedStream(script: [number, string][], then: 'close' | 'keepalive' = 'close') {
  const timers: ReturnType<typeof setTimeout>[] = [];
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const stop = () => { timers.forEach(clearTimeout); clearInterval(keepalive); };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => { try { controller.enqueue(new TextEncoder().encode(text)); } catch { stop(); } };
      let at = 0;
      for (const [delay, text] of script) { at += delay; timers.push(setTimeout(() => write(text), at)); }
      timers.push(setTimeout(() => {
        if (then === 'close') { try { controller.close(); } catch { /* cancelled */ } }
        else keepalive = setInterval(() => write(': keepalive\n\n'), 20);
      }, at + 1));
    },
    cancel: stop,
  });
  return { response: () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), stop };
}

function withEnv(values: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  return body().finally(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function settled(engine: InstanceType<typeof HermesEngine>, ms = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('turn never settled')), ms);
    engine.on('notification', (event: any) => {
      if (event.method === 'turn/completed') { clearTimeout(timer); resolve(event.params.turn); }
    });
  });
}

test('a silent run the gateway still reports is flagged alive, never stopped, and lands its answer', () => withEnv({
  // The dead-socket clock sits far above the 20 ms keepalive: at 100 ms a
  // loaded machine's event-loop lag alone looked like a dead socket, the
  // stream reconnected, and this deploy gate failed at random.
  TILLER_STALL_NOTICE_MS: '300', TILLER_STALL_CANCEL_MS: '1200', TILLER_STREAM_IDLE_MS: '1000',
}, async () => {
  // 2026-10-23: 109 s of context compression, then six photo analyses — no
  // event for ten minutes while /v1/runs said "running" — and the helm
  // stopped the run at exactly 600 s ("The model stopped responding").
  const engine = new HermesEngine();
  const events: any[] = [];
  const offered: any[] = [];
  (engine as any).offerAlternatives = (...args: unknown[]) => { offered.push(args); };
  engine.on('notification', (event: any) => events.push(event));
  const requests: string[] = [];
  // Socket alive, model silent well past the old cancel window (1.2 s here),
  // then the answer: keepalives every 20 ms, one terminal frame at 2.4 s.
  const quiet = scriptedStream([
    ...Array.from({ length: 120 }, (): [number, string] => [20, ': keepalive\n\n']),
    [10, frame({ event: 'run.completed', output: 'Six photos read.', runtime: { model: 'ZHIPU/GLM-5.3' } }, 'quiet-run:1')],
  ], 'keepalive');
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    if (url.endsWith('/v1/runs')) return Response.json({ run_id: 'quiet-run' });
    if (url.endsWith('/v1/runs/quiet-run/events')) return quiet.response();
    if (url.endsWith('/v1/runs/quiet-run')) return Response.json({ status: 'running', updated_at: 1 });
    if (url.endsWith('/v1/runs/quiet-run/stop')) return Response.json({ status: 'stopping' });
    throw new Error(`unexpected fetch: ${url}`);
  };
  const thread = await engine.startThread();
  const done = settled(engine, 8000);
  try {
    await engine.startTurn(thread.id, 'hello', 'quiet-client');
    const turn = await done;
    const stalls = events.filter(e => e.method === 'tiller/turnStalled');
    assert.equal(stalls.length, 1, 'one notice per silence while the gateway keeps reporting the run');
    const stalled = stalls[0];
    assert.deepEqual(Object.keys(stalled.params).sort(), ['alive', 'silentForMs', 'threadId', 'turnId']);
    assert.equal(stalled.params.alive, true, 'clients show "still working · Stop?", not "stuck"');
    assert.equal(stalled.params.threadId, thread.id);
    assert.equal(stalled.params.turnId, 'hermes-turn-quiet-client');
    assert.ok(stalled.params.silentForMs >= 300);
    assert.ok(events.indexOf(stalled) < events.findIndex(e => e.method === 'turn/completed'));
    // Polled when flagged and again while silent, never stopped.
    assert.ok(requests.filter(r => r === 'GET /v1/runs/quiet-run').length >= 3);
    assert.equal(requests.includes('POST /v1/runs/quiet-run/stop'), false, 'a run the gateway reports is never stopped by the helm');
    assert.equal(requests.filter(r => r.endsWith('/events')).length, 1, 'a live socket is never torn down for silence');
    assert.equal(turn.status, 'completed');
    assert.equal(events.filter(e => e.method === 'item/completed').at(-1).params.item.text, 'Six photos read.');
    assert.equal(offered.length, 0);
    assert.equal(engine.isRunning(thread.id), false);
  } finally { quiet.stop(); }
}));

test('a gateway that stops reporting a silent run fails it at the hard ceiling and offers other routes', () => withEnv({
  TILLER_STALL_NOTICE_MS: '300', TILLER_STALL_CANCEL_MS: '1200', TILLER_STREAM_IDLE_MS: '1000',
}, async () => {
  const engine = new HermesEngine();
  const events: any[] = [];
  const offered: any[] = [];
  (engine as any).offerAlternatives = (...args: unknown[]) => { offered.push(args); };
  engine.on('notification', (event: any) => events.push(event));
  const requests: string[] = [];
  const quiet = scriptedStream([], 'keepalive');
  let reporting = true;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    if (url.endsWith('/v1/runs')) return Response.json({ run_id: 'gone-quiet' });
    if (url.endsWith('/v1/runs/gone-quiet/events')) return quiet.response();
    if (url.endsWith('/v1/runs/gone-quiet')) {
      // Reports the run at first, then its status record stops answering.
      if (reporting) { reporting = false; return Response.json({ status: 'running', updated_at: 1 }); }
      return new Response('upstream down', { status: 502 });
    }
    if (url.endsWith('/v1/runs/gone-quiet/stop')) return Response.json({ status: 'stopping' });
    throw new Error(`unexpected fetch: ${url}`);
  };
  const thread = await engine.startThread();
  const done = settled(engine, 8000);
  try {
    await engine.startTurn(thread.id, 'hello', 'gone-client');
    const turn = await done;
    const stalls = events.filter(e => e.method === 'tiller/turnStalled').map(e => e.params.alive);
    assert.deepEqual(stalls, [true, false], 'clients hear when the gateway stops answering for the run');
    assert.ok(requests.includes('POST /v1/runs/gone-quiet/stop'));
    assert.equal(turn.status, 'failed');
    assert.equal(turn.error.message, 'The model stopped responding.');
    assert.equal(turn.model, 'ZHIPU/GLM-5.3');
    assert.equal(turn.executedModel, 'ZHIPU/GLM-5.3');
    assert.equal(offered.length, 1, 'the failure offers other routes');
    assert.equal(offered[0][2], 'The model stopped responding.');
    assert.equal(engine.isRunning(thread.id), false);
    assert.equal((engine as any).threads.get(thread.id).previousTurnInterrupted, true);
  } finally { quiet.stop(); }
}));

test('a Stop the gateway never confirms settles the silent turn as stopped, so the chat takes new messages', () => withEnv({
  TILLER_STALL_NOTICE_MS: '200', TILLER_STALL_CANCEL_MS: '60000', TILLER_STREAM_IDLE_MS: '1000',
}, async () => {
  const engine = new HermesEngine();
  const events: any[] = [];
  engine.on('notification', (event: any) => events.push(event));
  const requests: string[] = [];
  const quiet = scriptedStream([], 'keepalive');
  let stops = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    if (url.endsWith('/v1/runs')) return Response.json({ run_id: 'wedged-run' });
    if (url.endsWith('/v1/runs/wedged-run/events')) return quiet.response();
    // The gateway accepts the stop and then keeps the run "stopping" for ever.
    if (url.endsWith('/v1/runs/wedged-run')) return Response.json({ status: stops ? 'stopping' : 'running', updated_at: 1 });
    if (url.endsWith('/v1/runs/wedged-run/stop')) { stops += 1; return Response.json({ status: 'stopping' }); }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const thread = await engine.startThread();
  const done = settled(engine, 8000);
  try {
    await engine.startTurn(thread.id, 'hello', 'wedged-client');
    await engine.interrupt(thread.id);
    const turn = await done;
    assert.equal(turn.status, 'interrupted');
    assert.ok(stops >= 2, 'the stop is asked again before the helm lets go');
    assert.equal(engine.isRunning(thread.id), false);
  } finally { quiet.stop(); }
}));

test('data frames reset the stall clock; a running tool or an approval may be quiet as long as it takes', () => withEnv({
  TILLER_STALL_NOTICE_MS: '100', TILLER_STALL_CANCEL_MS: '200', TILLER_STREAM_IDLE_MS: '1000',
}, async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  const events: any[] = [];
  engine.on('notification', (event: any) => events.push(event));
  const deltas: [number, string][] = Array.from({ length: 8 }, (_, i) => [40, frame({ event: 'message.delta', delta: 'x' }, `run-busy:${i + 1}`)] as [number, string]);
  const script = scriptedStream([
    ...deltas, // 320 ms of steady output: longer than the cancel window, never silent
    [10, frame({ event: 'tool.started', call_id: 't', tool: 'terminal' }, 'run-busy:20')],
    [350, ': keepalive\n\n'], // a long tool: quiet past the cancel window
    [10, frame({ event: 'tool.completed', call_id: 't', result: 'ok' }, 'run-busy:21')],
    [10, frame({ event: 'approval.request', approval_id: 'a', command: 'reboot' }, 'run-busy:22')],
    [350, ': keepalive\n\n'], // waiting on the owner: quiet past the cancel window
    [10, frame({ event: 'approval.responded', approval_id: 'a', choice: 'once' }, 'run-busy:23')],
    [10, frame({ event: 'run.completed', output: 'xxxxxxxx', runtime: { model: 'ZHIPU/GLM-5.3' } }, 'run-busy:24')],
  ], 'keepalive');
  globalThis.fetch = async (input) => {
    if (String(input).endsWith('/events')) return script.response();
    throw new Error(`unexpected fetch: ${input}`);
  };
  try {
    await (engine as any).consume(thread, 'run-busy', 'turn-busy');
    assert.equal(events.find(e => e.method === 'tiller/turnStalled'), undefined);
    assert.equal(events.find(e => e.method === 'turn/completed').params.turn.status, 'completed');
  } finally { script.stop(); }
}));

test('an expired event journal settles from the run status instead of reporting the stream lost', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  const events: any[] = [];
  engine.on('notification', (event: any) => events.push(event));
  let journal = 0;
  const answer = 'A long answer that finished while nobody was attached. '.repeat(28);
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/events')) { journal += 1; return Response.json({ error: { message: 'Run not found' } }, { status: 404 }); }
    if (url.endsWith('/v1/runs/run-gone')) return Response.json({ status: 'completed', output: answer, usage: { runtime: { model: 'ZHIPU/GLM-5.3' } } });
    throw new Error(`unexpected fetch: ${url}`);
  };
  await (engine as any).consume(thread, 'run-gone', 'turn-gone');
  const turn = events.find(e => e.method === 'turn/completed').params.turn;
  assert.equal(turn.status, 'completed');
  assert.equal(events.find(e => e.method === 'item/completed').params.item.text, answer);
  assert.equal(journal, 1, 'one 404 is enough to ask the run itself');
});

test('a run whose journal is gone is followed through its status record until it finishes', () => withEnv({ TILLER_RUN_POLL_MS: '10' }, async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  const events: any[] = [];
  engine.on('notification', (event: any) => events.push(event));
  let journal = 0;
  let polls = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/events')) { journal += 1; return new Response('', { status: 404 }); }
    polls += 1;
    // Still running for a while (approval waiting on the owner on the way),
    // then done. An approval the stream never delivered is recovered from it.
    if (polls === 2) return Response.json({ status: 'waiting_for_approval', updated_at: 2, approval: { approval_id: 'ap', command: 'rm -rf /tmp/x' } });
    if (polls < 5) return Response.json({ status: 'running', updated_at: polls });
    return Response.json({ status: 'completed', output: 'Finished.', runtime: { model: 'ZHIPU/GLM-5.3' } });
  };
  await (engine as any).consume(thread, 'run-swept', 'turn-swept');
  assert.equal(journal, 1);
  assert.ok(events.some(e => e.method === 'tiller/approvalRequested' && e.params.params.command === 'rm -rf /tmp/x'));
  assert.equal(events.find(e => e.method === 'turn/completed').params.turn.status, 'completed');
  assert.equal(engine.listApprovals().length, 0, 'settling clears the recovered approval');
}));

test('SSE id lines are the replay cursor and a reconnect drops what was already applied', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  const deltas: string[] = [];
  engine.on('notification', (event: any) => {
    if (event.method === 'item/agentMessage/delta') deltas.push(event.params.delta);
  });
  const lastEventIds: (string | null)[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/events')) {
      lastEventIds.push(new Headers(init?.headers).get('last-event-id'));
      // The payload carries no event_id; only the SSE `id:` line names the entry.
      return new Response(lastEventIds.length === 1
        ? frame({ event: 'message.delta', delta: 'Hel' }, 'run-ids:1') + frame({ event: 'message.delta', delta: 'lo' }, 'run-ids:2')
        : frame({ event: 'message.delta', delta: 'lo' }, 'run-ids:2') // replayed
          + frame({ event: 'replay.truncated', resume_from_event_id: 'run-ids:4' }, 'run-ids:3')
          + frame({ event: 'message.delta', delta: '!' }, 'run-ids:5')
          + frame({ event: 'run.completed', output: 'Hello!', runtime: { model: 'ZHIPU/GLM-5.3' } }, 'run-ids:6'));
    }
    return Response.json({ status: 'running' });
  };
  await (engine as any).consume(thread, 'run-ids', 'turn-ids');
  assert.deepEqual(lastEventIds, [null, 'run-ids:2']);
  assert.deepEqual(deltas, ['Hel', 'lo', '!']);
});

test('a lost run acceptance is resent under the same Idempotency-Key, without a history download first', async () => {
  const engine = new HermesEngine();
  const keys: (string | null)[] = [];
  const paths: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    paths.push(new URL(url).pathname);
    if (url.endsWith('/v1/runs')) {
      keys.push(new Headers(init?.headers).get('idempotency-key'));
      if (keys.length === 1) return Response.json({ error: { message: 'bad gateway' } }, { status: 502 });
      if (keys.length === 2) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return Response.json({ run_id: 'kept-run' }, { status: 202 });
    }
    if (url.endsWith('/events')) return new Response(frame({ event: 'run.completed', output: 'ok', runtime: { model: 'ZHIPU/GLM-5.3' } }, 'kept-run:1'));
    throw new Error(`unexpected fetch: ${url}`);
  };
  const done = settled(engine);
  await engine.startTurn('hermes-resend', 'hello', 'resend-client');
  assert.equal((await done).status, 'completed');
  assert.equal(keys.length, 3);
  assert.ok(keys[0] && /^[\x21-\x7e]{1,255}$/.test(keys[0]));
  assert.deepEqual(new Set(keys).size, 1, 'every resend names the same turn');
  assert.ok(!paths.some(p => p.endsWith('/messages')), 'sending never waits on a transcript download');
});

test('refusals before the submit are typed so the ledger lets the message be resent', async () => {
  const { RejectedBeforeSubmit } = await import('./turnSubmissions.js');
  const engine = engineWithRunningThread();
  globalThis.fetch = async () => { throw new Error('nothing may be sent'); };
  const busy = await engine.startTurn('hermes-test-thread', 'again', 'busy-client').catch(e => e);
  assert.ok(busy instanceof RejectedBeforeSubmit);
  assert.equal(busy.status, 409);
  assert.match(busy.message, /already answering/);
  const invalid = await engine.startTurn('hermes-idle', 'x', 'bad-model', 'bad model').catch(e => e);
  assert.ok(invalid instanceof RejectedBeforeSubmit);
  assert.equal(invalid.status, 400);
  const uploads = new UploadStore(path.join(stateDir, 'typed-uploads'));
  const photo = uploads.put(Buffer.from('fixture'), 'photo.png');
  globalThis.fetch = async () => new Response('', { status: 503 });
  const upload = await prepareHermesInput([{ type: 'localImage', path: photo.path }], uploads).catch(e => e);
  assert.ok(upload instanceof RejectedBeforeSubmit);
  assert.equal(upload.status, 503);
  assert.equal(upload.retryable, true);
});

test('while the agent waits on a question, the next message answers it instead of being refused', async () => {
  const engine = engineWithRunningThread();
  const events: any[] = [];
  engine.on('notification', (event: any) => events.push(event));
  (engine as any).clarifies.set(5, { id: 5, runId: 'run-stop', threadId: 'hermes-test-thread', clarifyId: 'q1', question: 'Which room?', choices: null, multiSelect: false });
  let answer: any;
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), 'https://hermes.test/v1/runs/run-stop/clarify');
    answer = JSON.parse(String(init?.body));
    return Response.json({ resolved: true });
  };
  await engine.startTurn('hermes-test-thread', 'the kitchen', 'answer-client');
  assert.deepEqual(answer, { clarify_id: 'q1', response: 'the kitchen' });
  assert.equal(engine.ownsClarify(5), false);
  assert.equal(events.find(e => e.method === 'turn/started'), undefined, 'the running turn carries on');
  assert.ok(events.some(e => e.method === 'tiller/clarifyResolved' && e.params.id === 5));
});

test('a run accepted before a restart is recorded, followed again on boot, and forgotten once settled', async () => {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const runsFile = path.join(stateDir, 'hermes-active-runs.json');
  // Recorded at acceptance, before the stream is even opened.
  const first = new HermesEngine();
  let recorded: any;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/v1/runs')) return Response.json({ run_id: 'run-recorded' });
    if (url.endsWith('/events')) {
      recorded = JSON.parse(readFileSync(runsFile, 'utf8'))['hermes-recorded'];
      return new Response(frame({ event: 'run.completed', output: 'ok', runtime: { model: 'ZHIPU/GLM-5.3' } }, 'run-recorded:1'));
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const firstDone = settled(first);
  await first.startTurn('hermes-recorded', 'hi', 'recorded-client');
  await firstDone;
  assert.equal(recorded.runId, 'run-recorded');
  assert.equal(recorded.turnId, 'hermes-turn-recorded-client');
  assert.equal(JSON.parse(readFileSync(runsFile, 'utf8'))['hermes-recorded'], undefined);

  // A helm that died mid-run: the record is all a new process has.
  writeFileSync(runsFile, JSON.stringify({
    'hermes-orphan': { runId: 'run-orphan', turnId: 'hermes-turn-orphan', model: 'tiller-proxy::chosen', at: Date.now() },
    'hermes-ancient': { runId: 'run-ancient', turnId: 'hermes-turn-ancient', model: 'x', at: Date.now() - 2 * 24 * 60 * 60_000 },
    '../bad': { runId: 'run-bad', turnId: 't', model: 'x', at: Date.now() },
  }));
  const booted = new HermesEngine();
  const events: any[] = [];
  booted.on('notification', (event: any) => events.push(event));
  const opened: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    opened.push(new URL(url).pathname);
    if (url.endsWith('/v1/runs/run-orphan/events')) return new Response(
      frame({ event: 'approval.request', approval_id: 'old', command: 'ls' }, 'run-orphan:1')
      + frame({ event: 'approval.responded', approval_id: 'old', choice: 'once' }, 'run-orphan:2')
      + frame({ event: 'message.delta', delta: 'Back.' }, 'run-orphan:3')
      + frame({ event: 'run.completed', output: 'Back.', runtime: { model: 'chosen' } }, 'run-orphan:4'));
    throw new Error(`unexpected fetch: ${url}`);
  };
  const bootDone = settled(booted);
  assert.equal(booted.resumeActiveRuns(), 1);
  assert.equal(events[0].method, 'turn/started');
  assert.equal(events[0].params.turn.id, 'hermes-turn-orphan');
  const turn = await bootDone;
  assert.equal(turn.status, 'completed');
  assert.equal(turn.model, 'tiller-proxy::chosen');
  assert.deepEqual(opened, ['/v1/runs/run-orphan/events']);
  await new Promise(resolve => setTimeout(resolve, 1600));
  assert.equal(events.find(e => e.method === 'tiller/approvalRequested'), undefined, 'a replayed, long-answered approval is not pushed again');
  assert.deepEqual(JSON.parse(readFileSync(runsFile, 'utf8')), {});
});

test('a tool keeps one id live and on reopen, so a re-read matches the row it streamed', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  const live: string[] = [];
  engine.on('notification', ({ method, params }: any) => {
    if ((method === 'item/started' || method === 'item/completed') && params.item?.type === 'dynamicToolCall') live.push(params.item.id);
  });
  globalThis.fetch = async () => new Response(
    frame({ event: 'tool.started', call_id: 'call_bf3a', tool: 'terminal', arguments: '{"command":"date"}' }, 'run-tools:1')
    + frame({ event: 'tool.completed', call_id: 'call_bf3a', tool: 'terminal', result: 'Sat Oct 10' }, 'run-tools:2')
    + frame({ event: 'message.delta', delta: 'It is Saturday.' }, 'run-tools:3')
    + frame({ event: 'run.completed', output: 'It is Saturday.', runtime: { model: 'ZHIPU/GLM-5.3' } }, 'run-tools:4'));
  await (engine as any).consume(thread, 'run-tools', 'turn-tools');
  assert.deepEqual(live, ['hermes-tool-call_bf3a', 'hermes-tool-call_bf3a']);
  globalThis.fetch = async () => Response.json({ data: [
    { role: 'user', content: 'What day is it?' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_bf3a', function: { name: 'terminal', arguments: '{"command":"date"}' } }] },
    { role: 'tool', tool_call_id: 'call_bf3a', content: 'Sat Oct 10' },
    { role: 'assistant', content: 'It is Saturday.' },
  ] });
  const reopened = await engine.resume('hermes-test-thread');
  const tools = reopened.turns.flatMap((turn: any) => turn.items).filter((item: any) => item.type === 'dynamicToolCall');
  assert.deepEqual(tools.map((item: any) => [item.id, item.status]), [['hermes-tool-call_bf3a', 'completed']]);
});

test('a sent message is echoed to every screen on the thread, as the owner sent it', async () => {
  const { hermesEchoContent } = await import('./hermes.js');
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  thread.running = false;
  thread.runId = null;
  const events: any[] = [];
  engine.on('notification', (event: any) => events.push(event));
  globalThis.fetch = async () => Response.json({ error: { message: 'fixture: no run' } }, { status: 400 });
  await engine.startTurn('hermes-test-thread', 'Please say the word kiwi.', 'echo-client');
  const started = events.findIndex(e => e.method === 'turn/started');
  assert.deepEqual(events[started + 1], { method: 'item/completed', params: {
    threadId: 'hermes-test-thread', turnId: 'hermes-turn-echo-client',
    item: { type: 'userMessage', id: 'hermes-user-echo-client', clientId: 'echo-client', content: [{ type: 'text', text: 'Please say the word kiwi.' }] },
  } });
  // A photo: the echo is what the owner sent, not the gateway URL and filename lines the model gets.
  const sent = [{ type: 'text', text: 'What is this?', text_elements: [] }, { type: 'localImage', path: '/state/uploads/abc.png' }, { type: 'mention', name: 'x' }];
  assert.deepEqual(hermesEchoContent(sent), [{ type: 'text', text: 'What is this?' }, { type: 'localImage', path: '/state/uploads/abc.png' }]);
  assert.equal(hermesEchoContent('plain'), undefined);
  events.length = 0;
  thread.running = false;
  await engine.startTurn('hermes-test-thread', [
    { type: 'text', text: '(attachment: https://hermes.test/up/abc.png)' },
    { type: 'image_url', image_url: { url: 'https://hermes.test/up/abc.png' } },
    { type: 'text', text: 'What is this?' },
  ], 'echo-photo', undefined, { echo: hermesEchoContent(sent) });
  const photo = events.find(e => e.method === 'item/completed' && e.params.item.type === 'userMessage');
  assert.deepEqual(photo.params.item.content, [{ type: 'text', text: 'What is this?' }, { type: 'localImage', path: '/state/uploads/abc.png' }]);
});

test('a run the gateway lost to its own restart fails with that reason; only the owner\'s Stop reads as stopped', async () => {
  for (const stopped of [false, true]) {
    const engine = engineWithRunningThread();
    const thread = (engine as any).threads.get('hermes-test-thread');
    thread.stopRequested = stopped;
    (engine as any).offerAlternatives = () => {};
    globalThis.fetch = async (input) => {
      const url = String(input);
      // The restarted gateway has no journal for the run, only its status record.
      if (url.endsWith('/v1/runs/run-stop/events')) return new Response('', { status: 404 });
      if (url.endsWith('/v1/runs/run-stop')) return Response.json({ status: 'interrupted', error: 'The gateway restarted before this run settled.' });
      throw new Error(`unexpected fetch: ${url}`);
    };
    const done = settled(engine);
    await (engine as any).consume(thread, 'run-stop', 'turn-stop');
    const turn = await done;
    assert.equal(turn.status, stopped ? 'interrupted' : 'failed');
    if (!stopped) assert.equal(turn.error.message, 'The gateway restarted before this run settled.');
    // The next prompt tells the model "the owner stopped this" only when the owner did.
    assert.equal(thread.previousTurnInterrupted, stopped);
  }
});

test('Stop pressed while the gateway is still admitting the run stops it the moment it is admitted', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  thread.running = false;
  thread.runId = null;
  let admit!: () => void;
  const admitted = new Promise<void>(resolve => { admit = resolve; });
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    if (url.endsWith('/v1/runs')) { await admitted; return Response.json({ run_id: 'run-late' }); }
    if (url.endsWith('/v1/runs/run-late/stop')) return Response.json({ stopped: true });
    if (url.endsWith('/v1/runs/run-late/events')) return new Response(frame({ event: 'run.cancelled' }, 'run-late:1'));
    throw new Error(`unexpected fetch: ${url}`);
  };
  const done = settled(engine);
  const starting = engine.startTurn('hermes-test-thread', 'a long job', 'late-stop');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(thread.runId, null, 'still being admitted');
  await engine.interrupt('hermes-test-thread');
  assert.equal(calls.includes('POST /v1/runs/run-late/stop'), false, 'nothing to stop yet');
  admit();
  await starting;
  assert.ok(calls.includes('POST /v1/runs/run-late/stop'), calls.join(', '));
  assert.equal((await done).status, 'interrupted');
});

test('a fault while following a run ends the turn instead of leaving the thread answering for ever', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  thread.running = false;
  thread.runId = null;
  (engine as any).consume = async () => { throw new Error('fixture: a follower bug'); };
  globalThis.fetch = async (input) => {
    if (String(input).endsWith('/v1/runs')) return Response.json({ run_id: 'run-fault' });
    throw new Error(`unexpected fetch: ${input}`);
  };
  const quiet = console.error;
  console.error = () => {};
  try {
    const done = settled(engine);
    await engine.startTurn('hermes-test-thread', 'hello', 'fault-client');
    const turn = await done;
    assert.equal(turn.status, 'failed');
    assert.match(turn.error.message, /lost track of this answer/);
    assert.equal(thread.running, false);
    // The next message is a new turn, not "already answering this thread".
    let submits = 0;
    globalThis.fetch = async () => { submits += 1; return Response.json({ error: { message: 'fixture: no run' } }, { status: 400 }); };
    await engine.startTurn('hermes-test-thread', 'again', 'after-fault');
    assert.equal(submits, 1);
  } finally {
    console.error = quiet;
  }
});

// ---------------------------------------------------------------- models, reads and deliveries

test('thread/model/set pins a thread at once and null hands it back to the helm default', async () => {
  const { readFileSync } = await import('node:fs');
  const engine = new HermesEngine();
  globalThis.fetch = async () => Response.json({ data: [] });
  const started = await engine.startThread();
  const pinned = engine.setThreadModel(started.id, 'tiller-proxy::deepseek-v4.1-flash');
  assert.deepEqual(pinned, { threadId: started.id, model: 'tiller-proxy::deepseek-v4.1-flash', modelPinned: true });
  // On disk before the call returned, not at the next boot.
  assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'hermes-models.json'), 'utf8'))[started.id], 'tiller-proxy::deepseek-v4.1-flash');
  const reopened = await engine.resume(started.id);
  assert.equal(reopened.model, 'tiller-proxy::deepseek-v4.1-flash');
  globalThis.fetch = async () => Response.json({ data: [{ id: started.id.slice('hermes-'.length), title: 'Pinned' }, { id: 'unpinned-row' }] });
  const rows = (await engine.threadPage()).data;
  assert.deepEqual(rows.map(r => [r.model, r.modelPinned]), [['tiller-proxy::deepseek-v4.1-flash', true], ['ZHIPU/GLM-5.3', false]]);
  assert.deepEqual(engine.setThreadModel(started.id, null), { threadId: started.id, model: 'ZHIPU/GLM-5.3', modelPinned: false });
  assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'hermes-models.json'), 'utf8'))[started.id], undefined);
  assert.throws(() => engine.setThreadModel(started.id, 'bad model'), /Invalid Hermes model/);
});

test('a failed turn names its route and executed model exactly like a completed one', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  thread.model = 'tiller-proxy::deepseek-v4.1-flash';
  const events: any[] = [];
  (engine as any).offerAlternatives = () => {};
  engine.on('notification', (event: any) => events.push(event));
  globalThis.fetch = async () => new Response(frame({ event: 'run.failed', error: { message: 'HTTP 402: Insufficient Balance' } }, 'run-f:1'));
  await (engine as any).consume(thread, 'run-f', 'turn-f');
  const turn = events.find(e => e.method === 'turn/completed').params.turn;
  assert.equal(turn.model, 'tiller-proxy::deepseek-v4.1-flash');
  assert.equal(turn.executedModel, 'deepseek-v4.1-flash');
  // A submit the gateway refused has the same shape.
  thread.running = false;
  globalThis.fetch = async () => Response.json({ error: { message: 'route conflict' } }, { status: 400 });
  await engine.startTurn('hermes-test-thread', 'again', 'refused-client');
  const refused = events.filter(e => e.method === 'turn/completed').at(-1).params.turn;
  assert.deepEqual([refused.status, refused.model, refused.executedModel, refused.provider], ['failed', 'tiller-proxy::deepseek-v4.1-flash', 'deepseek-v4.1-flash', 'hermes']);
});

test('reopening always says whether a turn is running', async () => {
  globalThis.fetch = async () => Response.json({ data: [] });
  const idle = await new HermesEngine().resume('hermes-idle-reopen');
  assert.equal(idle.running, false);
  assert.equal(idle.activeTurnId, null);
  const engine = engineWithRunningThread();
  const live = await engine.resume('hermes-test-thread');
  assert.equal(live.running, true);
  assert.equal(live.activeTurnId, 'turn-stop');
});

test('a gateway that cannot answer never reads as an empty conversation, drawer or palette', async () => {
  const engine = new HermesEngine();
  // History: with nothing good yet, the reopen fails out loud…
  globalThis.fetch = async () => new Response('boom', { status: 500 });
  await assert.rejects(engine.resume('hermes-flaky'), /HTTP 500/);
  // …and after one good read, a failure serves that read, marked stale.
  globalThis.fetch = async () => Response.json({ data: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] });
  assert.equal((await engine.resume('hermes-flaky')).turns.length, 1);
  const thread = (engine as any).threads.get('hermes-flaky');
  thread.transcript.at = 0; // past the ten-minute freshness window
  globalThis.fetch = async () => new Response('boom', { status: 502 });
  const stale = await engine.resume('hermes-flaky');
  assert.equal(stale.stale, true);
  assert.match(stale.error!, /HTTP 502/);
  assert.equal(stale.turns.length, 1);
  assert.equal(thread.history.length, 2, 'a failed read keeps the history');
  assert.equal(thread.transcript.at, 0, 'a failure is never cached as fresh');
  // A conversation started here that the gateway has not registered yet is just empty.
  const created = await engine.startThread();
  globalThis.fetch = async () => new Response('', { status: 404 });
  assert.deepEqual((await engine.resume(created.id)).turns, []);

  // Skills: the error rides along, with the last good catalogue when there is one.
  globalThis.fetch = async () => new Response('', { status: 500 });
  assert.deepEqual(await engine.listSkills(), { skills: [], error: 'Hermes skills unavailable (HTTP 500).' });
  globalThis.fetch = async () => Response.json({ data: [{ name: 'tvctl', description: 'TV' }] });
  assert.deepEqual(await engine.listSkills(), { skills: [{ name: 'tvctl', description: 'TV', category: 'other' }] });
  (engine as any).skillCache.at = 0;
  globalThis.fetch = async () => new Response('', { status: 500 });
  const skills = await engine.listSkills();
  assert.equal(skills.skills.length, 1);
  assert.match(skills.error!, /HTTP 500/);

  // Drawer: the merged list never loses the other engines' rows, the honest page says why.
  const drawer = new HermesEngine();
  globalThis.fetch = async () => new Response('', { status: 503 });
  await assert.rejects(drawer.threadPage(), /HTTP 503/);
  assert.deepEqual(await drawer.listThreads(), []);
  globalThis.fetch = async () => Response.json({ data: [{ id: 'kept' }] });
  assert.equal((await drawer.threadPage()).data.length, 1);
  globalThis.fetch = async () => new Response('', { status: 503 });
  const page = await drawer.threadPage();
  assert.equal(page.stale, true);
  assert.deepEqual(page.data.map(r => r.id), ['hermes-kept']);
  assert.deepEqual((await drawer.listThreads()).map(r => r.id), ['hermes-kept']);
});

/** The gateway's GET /api/sessions: newest first, `limit` capped at 200, and the
 * pinned sessions a window missed appended after it, on every page. */
function sessionsGateway(rows: { id: string }[], pinned: { id: string }[], requests: string[] = []) {
  return async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requests.push(url.search);
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 200);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const window = rows.slice(offset, offset + limit);
    return Response.json({ data: [...window, ...pinned.map(s => ({ ...s, pinned: true }))], has_more: window.length >= limit });
  };
}

test('the drawer fills its page with conversations the owner can see, past archived threads and probes', async () => {
  const { archiveHermesThread } = await import('./hermes.js');
  // 2026-10-10: the gateway's newest forty were 26 archived test threads, so
  // the owner's drawer showed fifteen conversations.
  const hidden = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: `drawer-archived-${i}` })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: `tiller-probe-drawer-${i}` })),
  ];
  for (const row of hidden.slice(0, 30)) archiveHermesThread(`hermes-${row.id}`);
  const chats = Array.from({ length: 260 }, (_, i) => ({ id: `drawer-chat-${i}` }));
  const requests: string[] = [];
  globalThis.fetch = sessionsGateway([...hidden, ...chats], [{ id: 'drawer-pinned' }], requests) as typeof fetch;
  const engine = new HermesEngine();

  const first = await engine.threadPage();
  assert.deepEqual(first.data.map(r => r.id), [
    ...chats.slice(0, 40).map(r => `hermes-${r.id}`), 'hermes-drawer-pinned',
  ]);
  assert.equal(first.nextCursor, '80', 'the next page starts at the first conversation not shown');
  assert.deepEqual(requests, ['?limit=200&offset=0']);
  // The merged drawer (every engine) gets the same first page.
  assert.deepEqual((await engine.listThreads()).map(r => r.id), first.data.map(r => r.id));

  const second = await engine.threadPage({ cursor: first.nextCursor });
  assert.deepEqual(second.data.map(r => r.id), chats.slice(40, 80).map(r => `hermes-${r.id}`), 'a pin shows once');
  assert.equal(second.nextCursor, '120');

  // Paging on to the end lists every visible conversation exactly once.
  const seen = [...first.data, ...second.data].map(r => r.id);
  let cursor: string | null = second.nextCursor;
  while (cursor !== null) {
    const page = await engine.threadPage({ cursor });
    seen.push(...page.data.map(r => r.id));
    cursor = page.nextCursor;
  }
  assert.equal(seen.length, 261);
  assert.equal(new Set(seen).size, 261);
  // A cursor is a position, never anything that reaches the URL.
  requests.length = 0;
  await engine.threadPage({ cursor: '../../x' });
  assert.deepEqual(requests, ['?limit=200&offset=0']);
});

test('a drawer page reads on through a long run of hidden sessions, a bounded number of times', async () => {
  const probes = Array.from({ length: 1200 }, (_, i) => ({ id: `tiller-probe-run-${i}` }));
  const requests: string[] = [];
  globalThis.fetch = sessionsGateway([...probes, { id: 'drawer-survivor' }], [], requests) as typeof fetch;
  const engine = new HermesEngine();
  const first = await engine.threadPage();
  assert.deepEqual(first.data, []);
  assert.equal(requests.length, 5, 'five reads per page at most');
  assert.equal(first.nextCursor, '1000');
  const last = await engine.threadPage({ cursor: first.nextCursor });
  assert.deepEqual(last.data.map(r => r.id), ['hermes-drawer-survivor']);
  assert.equal(last.nextCursor, null);
});

test('scheduled runs ride along flagged and never take a conversation\'s place on a drawer page', async () => {
  // 2026-10-24: two cron jobs held 12–14 of the 40 drawer rows; a week of
  // them pushed every older chat out of reach.
  const rows = Array.from({ length: 150 }, (_, i) => i % 3 === 2
    ? { id: `cron_3f41c4bcd344_2026102${i}`, source: 'cron', title: 'free-near-shlomi' }
    : { id: `cron-page-chat-${i}`, source: 'api_server' });
  globalThis.fetch = sessionsGateway(rows, []) as typeof fetch;
  const engine = new HermesEngine();
  const first = await engine.threadPage();
  const chats = first.data.filter(r => !r.scheduled);
  const scheduled = first.data.filter(r => r.scheduled);
  assert.equal(chats.length, 40, 'forty conversations, whatever the scheduler wrote in between');
  assert.equal(scheduled.length, 19);
  assert.ok(scheduled.every(r => r.id.startsWith('hermes-cron_')));
  assert.equal(chats.some(r => 'scheduled' in r), false);
  assert.equal(first.nextCursor, '59');
  // A long run of scheduled sessions is still a bounded page.
  globalThis.fetch = sessionsGateway(Array.from({ length: 400 }, (_, i) => ({ id: `cron_job_${i}`, source: 'cron' })), []) as typeof fetch;
  const runs = await new HermesEngine().threadPage();
  assert.equal(runs.data.length, 120);
  assert.equal(runs.nextCursor, '120');
});

test('a delivered background result is announced with a short title and body for push', async () => {
  const { deliveryNotice } = await import('./hermes.js');
  assert.deepEqual(deliveryNotice('[Scheduled update] Morning brief: **3** meetings'), { title: 'Scheduled update', body: 'Morning brief: 3 meetings' });
  assert.deepEqual(deliveryNotice('[Background job proc_1a]\ncompleted\n\n[Video](/hermes-media/x.mp4)'), { title: 'Background job proc_1a', body: 'completed Video' });
  assert.deepEqual(deliveryNotice('no tag here'), { title: 'Hermes update', body: 'no tag here' });
  assert.ok(deliveryNotice('[T] ' + 'x'.repeat(1000)).body.length <= 240);
  const engine = new HermesEngine();
  const events: any[] = [];
  engine.on('notification', (event: any) => events.push(event));
  globalThis.fetch = async (input) => Response.json({ data: new URL(String(input)).searchParams.get('after') === '47'
    ? [{ id: 100, session_id: 'scheduled', content: '[Scheduled update] Garden watered.' }] : [] });
  await engine.pollDeliveries();
  assert.deepEqual(events.map(e => e.method), ['item/completed', 'tiller/delivery']);
  assert.deepEqual(events[1].params, { threadId: 'hermes-scheduled', id: 100, title: 'Scheduled update', body: 'Garden watered.' });
});

test('a remembered feed path that starts 404ing is probed afresh, and feed health shows failures with their status', async () => {
  const engine = new HermesEngine();
  (engine as any).deliveryPath = '/v1/deliveries';
  const seen: string[] = [];
  globalThis.fetch = async (input) => {
    const pathname = new URL(String(input)).pathname;
    seen.push(pathname);
    return pathname === '/v1/deliveries' ? new Response('', { status: 404 }) : Response.json({ data: [] });
  };
  await engine.pollDeliveries();
  assert.deepEqual(seen, ['/v1/deliveries', '/api/tiller/deliveries']);
  const healthy = engine.deliveryHealth();
  assert.equal(healthy.path, '/api/tiller/deliveries');
  assert.ok(healthy.lastOkAt! > 0);
  assert.equal(healthy.lastError, null);
  globalThis.fetch = async () => new Response('', { status: 500 });
  await assert.rejects(engine.pollDeliveries(), /HTTP 500/);
  const failing = engine.deliveryHealth();
  assert.match(failing.lastError!, /HTTP 500/);
  assert.equal(failing.lastOkAt, healthy.lastOkAt);
});

test('alternatives are offered only once the top choice passes a locked gateway run', async () => {
  const engine = new HermesEngine();
  const checked: string[] = [];
  (engine as any).confirmRoute = async (model: string) => { checked.push(model); return { ok: model !== 'tiller-proxy::a' }; };
  const pinged = ['a', 'b', 'c'].map(id => ({ model: 'tiller-proxy::' + id, label: id.toUpperCase(), ms: 5 }));
  const offered = await (engine as any).confirmedAlternatives(pinged);
  assert.deepEqual(checked, ['tiller-proxy::a', 'tiller-proxy::b']);
  assert.deepEqual(offered.map((a: any) => [a.model, a.confirmed]), [['tiller-proxy::b', true], ['tiller-proxy::c', undefined]]);
  (engine as any).confirmRoute = async () => ({ ok: false });
  assert.deepEqual(await (engine as any).confirmedAlternatives(pinged), []);
});

test('reopened Hermes conversations keep the gateway title', async () => {
  globalThis.fetch = async url => Response.json(String(url).endsWith('/messages')
    ? { data: [] } : { session: { title: 'Weekend plans' } });
  const resumed = await new HermesEngine().resume('hermes-named');
  assert.equal(resumed.name, 'Weekend plans');
});

test('trimmed final output and steering never duplicate or glue answer bubbles', async () => {
  assert.equal(completedOutputRemainder('\n\npart', 'partial answer'), 'ial answer');
  const emitted = await streamItems('trim-steer', [
    { event: 'message.delta', delta: 'Old draft.' },
    { event: 'run.steered' },
    { event: 'message.delta', delta: '\n\nRevised answer.' },
    { event: 'run.completed', output: 'Revised answer.', runtime: { model: 'ZHIPU/GLM-5.3' } },
  ]);
  assert.deepEqual(itemsOfType(emitted, 'agentMessage').map(item => item.text), ['Old draft.', 'Revised answer.']);
  const sealed = await streamItems('trim-sealed', [
    { event: 'message.delta', delta: '\n\nFinal answer.' },
    { event: 'approval.request', approval_id: 'after-answer', command: 'test' },
    { event: 'run.completed', output: 'Final answer.', runtime: { model: 'ZHIPU/GLM-5.3' } },
  ]);
  assert.equal(itemsOfType(sealed, 'agentMessage').length, 1);
});

test('gateway progress and an undelivered late correction reach the thread', async () => {
  const engine = engineWithRunningThread();
  const thread = (engine as any).threads.get('hermes-test-thread');
  const events: any[] = [];
  engine.on('notification', event => events.push(event));
  globalThis.fetch = async () => new Response(
    frame({ event: 'run.status', kind: 'retry', message: 'Retrying in 60 s' }, 'status:1') +
    frame({ event: 'run.completed', output: 'done', pending_steer: 'Use the kitchen', runtime: { model: 'ZHIPU/GLM-5.3' } }, 'status:2'));
  await (engine as any).consume(thread, 'status', 'turn-stop');
  assert.deepEqual(events.find(e => e.method === 'tiller/turnProgress')?.params,
    { threadId: thread.id, turnId: 'turn-stop', kind: 'retry', message: 'Retrying in 60 s' });
  assert.deepEqual(events.find(e => e.method === 'tiller/steerUndelivered')?.params,
    { threadId: thread.id, turnId: 'turn-stop', text: 'Use the kitchen' });
});

test('reopened history groups exchanges and restores validated photos', async () => {
  const uploads = new UploadStore(path.join(stateDir, 'history-uploads'));
  const photo = uploads.put(Buffer.from('fixture'), 'photo.png');
  const engine = new HermesEngine();
  engine.attachUploads(uploads);
  globalThis.fetch = async () => Response.json({ data: [
    { id: 10, role: 'user', content: 'Look\n(attachment: https://hermes.test/up/' + path.basename(photo.path) + ')\n\n[Personal context evidence]\nprivate context' },
    { id: 11, role: 'assistant', content: 'Checking.', reasoning: 'Consider the photo.', tool_calls: [{ id: 'call-photo', function: { name: 'test', arguments: '{}' } }] },
    { id: 12, role: 'tool', tool_call_id: 'call-photo', content: 'ok' },
    { id: 13, role: 'assistant', content: 'Done.' },
    { id: 14, role: 'user', content: 'Thanks' },
    { id: 15, role: 'assistant', content: 'Welcome.' },
  ] });
  const resumed = await engine.resume('hermes-history-photo');
  assert.equal(resumed.authoritative, true);
  assert.equal(resumed.turns.length, 2);
  const first = resumed.turns[0] as any;
  assert.deepEqual(first.items.map((item: any) => item.type), ['userMessage', 'reasoning', 'agentMessage', 'dynamicToolCall', 'agentMessage']);
  assert.deepEqual(first.items[0].content, [{ type: 'text', text: 'Look' }, { type: 'localImage', path: photo.path }]);
});

test('a concurrency refusal retries with the same idempotency key and a connect refusal is resendable', async () => {
  const engine = new HermesEngine();
  const thread = await engine.startThread();
  const keys: string[] = [];
  let submits = 0;
  const done = settled(engine);
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/events')) return new Response(frame({ event: 'run.completed', output: 'ok', runtime: { model: 'ZHIPU/GLM-5.3' } }, 'retry:1'));
    keys.push(String((init?.headers as any)['Idempotency-Key']));
    return ++submits === 1 ? Response.json({ error: { message: 'Too many concurrent runs' } }, { status: 429, headers: { 'Retry-After': '0' } }) : Response.json({ run_id: 'retry' });
  };
  await engine.startTurn(thread.id, 'hello', 'retry');
  await done;
  assert.equal(submits, 2);
  assert.equal(new Set(keys).size, 1);
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); };
  const error = await engine.startTurn(thread.id, 'again', 'refused').catch(error => error);
  assert.equal(error.name, 'RejectedBeforeSubmit');
  assert.match(error.message, /cannot be reached/);
});

test('startup retires obsolete pins after persistence initialization', async () => {
  const { spawnSync } = await import('node:child_process');
  const { writeFileSync, readFileSync } = await import('node:fs');
  const dir = mkdtempSync(path.join(tmpdir(), 'hermes-retire-'));
  try {
    writeFileSync(path.join(dir, 'hermes-models.json'), JSON.stringify({ 'hermes-old': 'tiller-proxy::deepseek-v4.1-flash', 'hermes-kept': 'other' }));
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "const h = await import('./server/src/hermes.ts'); console.log(h.hermesDefaultModel());"], {
      cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, TILLER_STATE_DIR: dir, TILLER_HERMES_MODEL: 'chosen-default' },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), 'chosen-default');
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'hermes-models.json'), 'utf8')), { 'hermes-kept': 'other' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('trusted surface instructions remain separate from the owner input', async () => {
  const engine = new HermesEngine();
  const thread = await engine.startThread();
  let request: any;
  globalThis.fetch = async (_url, init) => {
    request = JSON.parse(String(init?.body));
    return Response.json({ error: { message: 'fixture refusal' } }, { status: 400 });
  };
  await engine.startTurn(thread.id, 'hello', 'surface', undefined, { surfaceInstructions: 'Device: fixture-phone' });
  assert.equal(request.input, 'hello');
  assert.ok(request.instructions.endsWith('\nDevice: fixture-phone'));
});
