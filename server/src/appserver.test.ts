import assert from 'node:assert/strict';
import test from 'node:test';
import { AppServer } from './appserver.js';

// A real child stdio transport exercises handshake, pending-request cleanup
// and late replies. This is a protocol test, not an agent canary.
const child = `
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (!m.id || m.method === 'hang') return;
  process.stdout.write(JSON.stringify({id:m.id, result:m.method}) + '\\n');
});`;

test('RPC timeout returns an unknown-outcome error and subsequent calls still work', async () => {
  // 500 ms covered node's own start-up on an idle machine only; under a loaded
  // laptop the initialize itself timed out and failed the deploy gate (2026-09-19).
  const bridge = new AppServer(3000, process.execPath, ['-e', child]);
  try {
    assert.equal(await bridge.rpc('read', {}), 'read');
    await assert.rejects(bridge.rpc('hang', {}), /timed out.*execution outcome is unknown/);
    assert.equal(await bridge.rpc('resume', {}), 'resume');
  } finally { bridge.dispose(); }
});

test('spawn failure rejects requests instead of crashing the server', async () => {
  const bridge = new AppServer(500, '/tiller-test/nonexistent-codex');
  try { await assert.rejects(bridge.rpc('read', {}), /ENOENT/); }
  finally { bridge.dispose(); }
});

test('an immediately exiting launcher cannot crash the host with EPIPE', async () => {
  for (let attempt = 0; attempt < 12; attempt++) {
    const bridge = new AppServer(500, '/bin/false');
    try { await assert.rejects(bridge.rpc('read', {})); }
    finally { bridge.dispose(); }
  }
});

// ------------------------------------------------------------ server requests

// A fake codex that makes requests of Tiller on cue (`emit`) and reports every
// reply it gets back as a `test/reply` notification, so the wire shape can be
// asserted exactly.
const requester = `
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'emit') {
    for (const message of m.params.messages) process.stdout.write(JSON.stringify(message) + '\\n');
    process.stdout.write(JSON.stringify({ id: m.id, result: { ok: true } }) + '\\n');
    return;
  }
  if (m.id !== undefined && !m.method) {
    process.stdout.write(JSON.stringify({ method: 'test/reply', params: m }) + '\\n');
    return;
  }
  if (m.id) process.stdout.write(JSON.stringify({ id: m.id, result: m.method }) + '\\n');
});`;

type Seen = { method: string; params: any };

function harness(options: { questionTimeoutMs?: number } = {}) {
  const bridge = new AppServer(5000, process.execPath, ['-e', requester], options);
  const seen: Seen[] = [];
  bridge.on('notification', (event: Seen) => seen.push(event));
  const emit = (...messages: unknown[]) => bridge.rpc('emit', { messages });
  const waitFor = async (predicate: (event: Seen) => boolean, label: string): Promise<Seen> => {
    for (let i = 0; i < 200; i++) {
      const found = seen.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const reply = (id: number | string) => waitFor((e) => e.method === 'test/reply' && e.params.id === id, `reply ${id}`).then((e) => e.params);
  return { bridge, seen, emit, waitFor, reply };
}

test('requestUserInput becomes clarify questions answered as one codex response', async () => {
  const { bridge, seen, emit, reply } = harness();
  try {
    await emit({
      id: 7, method: 'item/tool/requestUserInput',
      params: {
        threadId: 't1', turnId: 'u1', itemId: 'call-1', isBlocking: true,
        questions: [
          { id: 'db', header: 'Database', question: 'Which store should the cache use?', options: [{ label: 'Redis', description: 'fast' }, { label: 'SQLite', description: 'local' }] },
          { id: 'color', header: 'Color', question: 'Pick a colour', options: null },
        ],
      },
    });
    const asked = seen.filter((e) => e.method === 'tiller/clarifyRequested').map((e) => e.params);
    assert.equal(asked.length, 2);
    assert.deepEqual(asked[0].choices, ['Redis', 'SQLite']);
    assert.equal(asked[0].question, 'Database: Which store should the cache use?');
    assert.equal(asked[0].threadId, 't1');
    assert.equal(asked[1].choices, null);
    assert.deepEqual(bridge.listClarifies().map((c) => c.id), asked.map((c) => c.id));
    assert.equal(bridge.listApprovals().length, 0, 'a question is not an approval');

    bridge.resolveClarify(asked[0].id, 'redis');
    assert.ok(seen.some((e) => e.method === 'tiller/clarifyResolved' && e.params.id === asked[0].id));
    assert.equal(bridge.ownsClarify(asked[0].id), false);
    assert.equal(bridge.ownsClarify(asked[1].id), true);
    bridge.resolveClarify(asked[1].id, 'teal');
    const response = await reply(7);
    assert.deepEqual(response.result, { answers: { db: { answers: ['Redis'] }, color: { answers: ['user_note: teal'] } } });
    assert.equal(bridge.listClarifies().length, 0);
    assert.throws(() => bridge.resolveClarify(asked[1].id, 'again'), /gone/);
  } finally { bridge.dispose(); }
});

test('a non-blocking question auto-resolves with what was answered', async () => {
  const { bridge, seen, emit, reply } = harness({ questionTimeoutMs: 50 });
  try {
    await emit({ id: 3, method: 'item/tool/requestUserInput', params: { threadId: 't', turnId: 'u', itemId: 'i', isBlocking: false, questions: [{ id: 'q', header: 'H', question: 'Q?' }] } });
    const response = await reply(3);
    assert.deepEqual(response.result, { answers: {} });
    assert.ok(seen.some((e) => e.method === 'tiller/clarifyResolved' && e.params.reason === 'timeout'));
    assert.equal(bridge.listClarifies().length, 0);
  } finally { bridge.dispose(); }
});

test('each approval family gets its own response shape', async () => {
  const { bridge, emit, reply } = harness();
  try {
    await emit(
      { id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'a', command: 'ls' } },
      { id: 2, method: 'execCommandApproval', params: { conversationId: 't', command: ['ls'] } },
      { id: 3, method: 'item/permissions/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'p', cwd: '/w', reason: 'net', permissions: { network: { enabled: true }, fileSystem: null } } },
      { id: 4, method: 'item/permissions/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'p2', cwd: '/w', permissions: { network: { enabled: true } } } },
      { id: 5, method: 'mcpServer/elicitation/request', params: { threadId: 't', serverName: 'docs', mode: 'form', message: 'Allow docs.search?', requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'] } } },
      { id: 6, method: 'mcpServer/elicitation/request', params: { threadId: 't', serverName: 'x', mode: 'form', message: 'Name?', requestedSchema: { type: 'object', properties: { name: { type: 'string', default: 'tiller' } } } } },
      { id: 8, method: 'mcpServer/elicitation/request', params: { threadId: 't', serverName: 'x', mode: 'url', url: 'https://example.test', elicitationId: 'e', message: 'Sign in' } },
    );
    assert.deepEqual(bridge.listApprovals().map((a) => a.id), [1, 2, 3, 4, 5, 6, 8]);
    bridge.resolveApproval(1, 'accept');
    assert.deepEqual((await reply(1)).result, { decision: 'accept' });
    bridge.resolveApproval(2, 'approvedForSession');
    assert.deepEqual((await reply(2)).result, { decision: 'approved_for_session' });
    bridge.resolveApproval(3, 'acceptForSession');
    assert.deepEqual((await reply(3)).result, { permissions: { network: { enabled: true } }, scope: 'session' });
    bridge.resolveApproval(4, 'decline');
    assert.deepEqual((await reply(4)).result, { permissions: {}, scope: 'turn' });
    bridge.resolveApproval(5, 'acceptForSession');
    assert.deepEqual((await reply(5)).result, { action: 'accept', content: {}, _meta: { persist: 'session' } });
    bridge.resolveApproval(6, 'accept');
    assert.deepEqual((await reply(6)).result, { action: 'accept', content: { name: 'tiller' } });
    bridge.resolveApproval(8, 'decline');
    assert.deepEqual((await reply(8)).result, { action: 'decline', content: null });
    assert.equal(bridge.listApprovals().length, 0);
  } finally { bridge.dispose(); }
});

test('serverRequest/resolved clears dock entries codex no longer waits on', async () => {
  const { bridge, seen, emit, waitFor } = harness();
  try {
    await emit(
      { id: 11, method: 'item/fileChange/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'f' } },
      { id: 12, method: 'item/tool/requestUserInput', params: { threadId: 't', turnId: 'u', itemId: 'q', isBlocking: true, questions: [{ id: 'a', header: 'A', question: 'A?' }] } },
      { method: 'serverRequest/resolved', params: { threadId: 't', requestId: 11 } },
      { method: 'serverRequest/resolved', params: { threadId: 't', requestId: 12 } },
    );
    await waitFor((e) => e.method === 'serverRequest/resolved' && e.params.requestId === 12, 'forwarded resolution');
    assert.equal(bridge.listApprovals().length, 0);
    assert.equal(bridge.listClarifies().length, 0);
    assert.ok(seen.some((e) => e.method === 'tiller/approvalResolved' && e.params.id === 11 && e.params.reason === 'resolved'));
    assert.ok(seen.some((e) => e.method === 'tiller/clarifyResolved' && e.params.reason === 'resolved'));
    assert.throws(() => bridge.resolveApproval(11, 'accept'), /No pending approval/);
  } finally { bridge.dispose(); }
});

test('requests Tiller cannot serve are answered at once, never parked', async () => {
  const { bridge, emit, reply } = harness();
  try {
    await emit(
      { id: 21, method: 'item/tool/call', params: { threadId: 't', turnId: 'u', callId: 'c', tool: 'x', arguments: {} } },
      { id: 22, method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized' } },
      { id: 'abc', method: 'item/newKind/requestApproval', params: { threadId: 't' } },
    );
    const tool = await reply(21);
    assert.equal(tool.result.success, false);
    assert.equal(tool.result.contentItems[0].type, 'inputText');
    assert.equal((await reply(22)).error.code, -32601);
    // An unknown approval-shaped request still reaches the dock, under a numeric local id.
    const [unknown] = bridge.listApprovals();
    assert.equal(unknown.method, 'item/newKind/requestApproval');
    assert.equal(typeof unknown.id, 'number');
    bridge.resolveApproval(unknown.id, 'accept');
    assert.deepEqual((await reply('abc')).result, { decision: 'accept' });
  } finally { bridge.dispose(); }
});

test('approvalResponse and userInputAnswers map the dock vocabulary', async () => {
  const { approvalResponse, userInputAnswers } = await import('./appserver.js');
  assert.deepEqual(approvalResponse('item/fileChange/requestApproval', {}, 'approved'), { decision: 'accept' });
  // Legacy ReviewDecision: a denial is `{ denied: { rejection } }`, not a bare string.
  assert.deepEqual(approvalResponse('applyPatchApproval', {}, 'decline'), { decision: { denied: { rejection: 'rejected by user' } } });
  assert.deepEqual(approvalResponse('execCommandApproval', {}, 'denied'), { decision: { denied: { rejection: 'rejected by user' } } });
  assert.deepEqual(approvalResponse('execCommandApproval', {}, 'cancel'), { decision: 'abort' });
  assert.deepEqual(approvalResponse('item/commandExecution/requestApproval', {}, 'cancel'), { decision: 'cancel' });
  // A raw codex value the dock does not know passes through unchanged.
  assert.deepEqual(approvalResponse('item/commandExecution/requestApproval', {}, 'somethingNew'), { decision: 'somethingNew' });
  // Never accept an elicitation on an unrecognised decision.
  assert.deepEqual(approvalResponse('mcpServer/elicitation/request', { mode: 'form' }, '??'), { action: 'cancel', content: null });
  // "Session" without a persist offer is a plain accept.
  assert.deepEqual(approvalResponse('mcpServer/elicitation/request', { mode: 'form', requestedSchema: {} }, 'acceptForSession'), { action: 'accept', content: {} });
  assert.deepEqual(userInputAnswers(['Yes', 'No'], ' no '), ['No']);
  assert.deepEqual(userInputAnswers([], 'free text'), ['user_note: free text']);
});

test('a server request that arrives as codex goes away cannot throw out of the stream handler', () => {
  const bridge = new AppServer(500, '/tiller-test/nonexistent-codex');
  const logs: string[] = [];
  bridge.on('log', (line: string) => logs.push(line));
  bridge.on('notification', () => {});
  bridge.dispose();
  const feed = (message: unknown) => (bridge as any).onLine(JSON.stringify(message));
  assert.doesNotThrow(() => feed({ id: 9, method: 'item/tool/call', params: {} }));
  assert.doesNotThrow(() => feed({ id: 10, method: 'account/chatgptAuthTokens/refresh', params: {} }));
  assert.doesNotThrow(() => feed({ id: 11, method: 'item/tool/requestUserInput', params: { questions: [] } }));
  assert.ok(logs.some((line) => /could not answer codex request 9/.test(line)));
});
