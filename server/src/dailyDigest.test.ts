import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateDigestInput, buildDigestPrompt, summaryOf, DigestStore, runDailyDigest, DIGEST_LIMITS, digestRequestKey } from './dailyDigest.js';

test('digest input is validated and capped; empty days are refused', () => {
  assert.throws(() => validateDigestInput({}), /YYYY-MM-DD/);
  assert.throws(() => validateDigestInput({ day: '2026-09-18', calls: [], sms: [] }), /Nothing to digest/);
  assert.throws(() => validateDigestInput({ day: '2026-09-18', calls: Array.from({ length: DIGEST_LIMITS.calls + 1 }, () => ({ transcript: 'x' })) }), /At most/);
  const input = validateDigestInput({ day: '2026-09-18', calls: [{ callId: 'abc', contact: 'Dana', file: 'Call recording Dana_250918.m4a', transcript: 't'.repeat(DIGEST_LIMITS.transcriptChars + 10) }, { transcript: '   ' }],
    sms: [{ at: 1, direction: 'out', address: '+10000000000', body: 'hi' }, { at: 2, direction: 'weird', address: '', body: '' }] });
  assert.equal(input.calls.length, 1);
  assert.equal(input.calls[0].transcript.length, DIGEST_LIMITS.transcriptChars);
  assert.equal(input.sms.length, 1);
  assert.equal(input.sms[0].direction, 'out');
});

test("the prompt groups a contact's calls and SMS, names the day, and asks for the SUMMARY line", () => {
  const prompt = buildDigestPrompt(validateDigestInput({ day: '2026-09-18',
    calls: [{ contact: 'Dana', file: 'a.m4a', startedAt: 1789700000, durationMs: 120000, transcript: 'we talked about the roof' }],
    sms: [{ at: 1789700000000, direction: 'in', address: '+1', name: 'Dana', body: 'send me the quote' }, { at: 1789700100000, direction: 'out', address: '+2', body: 'ok tomorrow' }] }));
  assert.match(prompt, /^Daily digest · 2026-09-18/);
  assert.match(prompt, /### Dana[\s\S]*CALL[\s\S]*roof[\s\S]*SMS:[\s\S]*them → me: send me the quote/);
  assert.match(prompt, /### \+2[\s\S]*me → them: ok tomorrow/);
  assert.match(prompt, /starts exactly with "SUMMARY:"/);
  assert.ok(prompt.length <= DIGEST_LIMITS.promptChars);
});

test('summaryOf prefers the SUMMARY line and caps at 280 characters', () => {
  assert.equal(summaryOf('# Notes\nstuff\n**SUMMARY:** Two calls, one promise to Dana.'), 'Two calls, one promise to Dana.');
  assert.equal(summaryOf('no summary line here **bold**').startsWith('no summary line here bold'), true);
  assert.ok(summaryOf('SUMMARY: ' + 'x'.repeat(400)).length <= 280);
});

test('a digest run falls over to a pingable alternative, records the thread, attaches calls and notifies with the summary', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-digest-'));
  try {
    const store = new DigestStore(path.join(dir, 'digests.json'));
    const input = validateDigestInput({ day: '2026-09-18', calls: [{ callId: 'c1', contact: 'Dana', transcript: 'roof talk' }], sms: [] });
    const row = store.record({ day: input.day, status: 'running', threadId: null, model: null, summary: '', calls: 1, sms: 0, callIds: ['c1'] });
    const turns: { model?: string }[] = []; const attached: string[] = []; const notices: any[] = [];
    const done = await runDailyDigest(store, row, input, {
      reflectModel: 'tiller-proxy::claude-opus-5',
      startThread: async (model) => { assert.equal(model, 'tiller-proxy::claude-opus-5'); return 'hermes-digest-1'; },
      startTurn: async (_id, text, model) => { assert.match(text, /roof talk/); turns.push({ model }); },
      // The waiter now subscribes before the submit; read the outcome once that submit has run.
      waitForTurn: async () => { await Promise.resolve(); return turns.length === 1 ? { status: 'failed', error: 'HTTP 402: Insufficient Balance' } : { status: 'completed' }; },
      replyText: async () => '## Dana\nRoof quote pending.\n\nSUMMARY: One call with Dana about the roof; quote due tomorrow.',
      alternatives: async () => [{ model: 'tiller-proxy::oai/gpt-5.6-sol', label: 'GPT-5.6', ms: 7000 }],
      attachCall: (callId, threadId) => attached.push(callId + '@' + threadId),
      notify: (p) => notices.push(p),
    });
    assert.equal(done.status, 'completed');
    assert.equal(done.model, 'tiller-proxy::oai/gpt-5.6-sol');
    assert.equal(done.threadId, 'hermes-digest-1');
    assert.equal(done.summary, 'One call with Dana about the roof; quote due tomorrow.');
    assert.deepEqual(turns, [{ model: undefined }, { model: 'tiller-proxy::oai/gpt-5.6-sol' }]);
    assert.deepEqual(attached, ['c1@hermes-digest-1']);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].tag, 'tiller-daily-digest');
    assert.equal(notices[0].threadId, 'hermes-digest-1');
    assert.equal(new DigestStore(path.join(dir, 'digests.json')).list()[0].summary, done.summary);
    // A non-capacity failure does not hunt for alternatives and notifies the failure.
    const row2 = store.record({ day: input.day, status: 'running', threadId: null, model: null, summary: '', calls: 1, sms: 0, callIds: [] });
    const failed = await runDailyDigest(store, row2, input, {
      reflectModel: 'tiller-proxy::claude-opus-5', startThread: async () => 't2', startTurn: async () => {},
      waitForTurn: async () => ({ status: 'failed', error: 'Hermes route mismatch: requested a, executed b.' }),
      replyText: async () => '', alternatives: async () => { throw new Error('must not be asked'); }, attachCall: () => {}, notify: (p) => notices.push(p),
    });
    assert.equal(failed.status, 'failed');
    assert.match(notices[1].title, /failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('digest duplicate detection and restart receipts preserve retryability',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-digest-audit-'));
  try {
    const file=path.join(dir,'receipts.json'),store=new DigestStore(file);
    const input=validateDigestInput({day:'2026-09-19',calls:[{contact:'test',file:'call',transcript:'hello'}]});
    const key=digestRequestKey(input);
    assert.equal(key,digestRequestKey(validateDigestInput(JSON.parse(JSON.stringify(input)))));
    const row=store.record({day:input.day,status:'running',threadId:null,model:null,summary:'',calls:1,sms:0,callIds:[],requestKey:key});
    assert.equal(store.findRequest(key)?.id,row.id);
    const restored=new DigestStore(file);
    assert.equal(restored.get(row.id)?.status,'failed');assert.equal(restored.findRequest(key),undefined);
    restored.update(row.id,{status:'completed'});
    assert.equal(new DigestStore(file).findRequest(key)?.id,row.id);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('a turn that fails inside startTurn is seen at once, not after the six-minute timeout', async () => {
  const { EventEmitter } = await import('node:events');
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-digest-order-'));
  try {
    const store = new DigestStore(path.join(dir, 'digests.json'));
    const input = validateDigestInput({ day: '2026-09-20', calls: [{ contact: 'Dana', transcript: 'roof talk' }], sms: [] });
    const row = store.record({ day: input.day, status: 'running', threadId: null, model: null, summary: '', calls: 1, sms: 0, callIds: [] });
    const bus = new EventEmitter();
    const order: string[] = [];
    let listeners = 0;
    const started = Date.now();
    const done = await runDailyDigest(store, row, input, {
      reflectModel: 'tiller-proxy::claude-opus-5',
      startThread: async () => 'hermes-digest-order',
      // The engine reports a refused submit as a turn/completed before startTurn returns.
      startTurn: async (_id, _text, model) => {
        order.push('start ' + (model ?? 'default'));
        if (model === 'tiller-proxy::broken') throw new Error('Invalid Hermes model');
        bus.emit('completed', model ? { status: 'completed' } : { status: 'failed', error: 'HTTP 402: Insufficient Balance' });
      },
      waitForTurn: (_id, _timeout, signal) => new Promise((resolve) => {
        order.push('listen');
        listeners += 1;
        const settle = (result: { status: string; error?: string }) => { listeners -= 1; bus.off('completed', settle); resolve(result); };
        bus.on('completed', settle);
        signal?.addEventListener('abort', () => settle({ status: 'cancelled' }), { once: true });
      }),
      replyText: async () => 'SUMMARY: Done.',
      alternatives: async () => [{ model: 'tiller-proxy::broken', label: 'Broken', ms: 1 }, { model: 'tiller-proxy::oai/gpt-5.6-sol', label: 'GPT-5.6', ms: 1 }],
      attachCall: () => {}, notify: () => {},
    });
    assert.equal(done.status, 'completed');
    assert.equal(done.model, 'tiller-proxy::oai/gpt-5.6-sol');
    assert.deepEqual(order, ['listen', 'start default', 'listen', 'start tiller-proxy::broken', 'listen', 'start tiller-proxy::oai/gpt-5.6-sol']);
    assert.equal(listeners, 0, 'a submit that throws drops its waiter');
    assert.ok(Date.now() - started < 1000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('digest times read in the phone timezone; an unknown zone falls back to marked UTC', () => {
  const material = { day: '2026-09-18', calls: [{ contact: 'Dana', file: 'a.m4a', startedAt: 1789700000, transcript: 'early call' }],
    sms: [{ at: 1789700000000, direction: 'in', address: '+1', body: 'up already?' }] };
  const local = buildDigestPrompt(validateDigestInput({ ...material, tz: 'Asia/Jerusalem' }));
  assert.match(local, /CALL 05:53/);
  assert.match(local, /\[05:53\] them → me: up already\?/);
  assert.match(local, /Times are local \(Asia\/Jerusalem\)/);
  const utc = buildDigestPrompt(validateDigestInput({ ...material, tz: 'Mars/Olympus' }));
  assert.match(utc, /CALL 02:53Z/);
  assert.doesNotMatch(utc, /Times are local/);
});
