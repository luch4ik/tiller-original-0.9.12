import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelChoice } from './protocol.js';
import { attachmentInput, needsResync, REPLAY_BACKLOG, routeNeedsFreshThread, shouldAdopt, terminalChangeMarker, threadStartParams } from './useHelm.js';

test('terminal refresh markers distinguish root changes and ignore observation timestamps', () => {
  assert.equal(terminalChangeMarker({ rolloutVersion: 'root:1', rolloutSize: 10, observedAt: 50 }), 'root:1');
  assert.notEqual(terminalChangeMarker({ rolloutVersion: 'root:1' }), terminalChangeMarker({ rolloutVersion: 'new-root:1' }));
  assert.equal(terminalChangeMarker({ rolloutMtime: 100, rolloutSize: 20, observedAt: 200 }), '100:20');
  assert.equal(terminalChangeMarker({ observedAt: 200 }), null);
});

test('a reconnect re-reads the thread only when replay could not have covered the gap', () => {
  // The first ready is the initial open — history is being fetched anyway.
  assert.equal(needsResync(0, 1200, false), false);
  assert.equal(needsResync(700, 1200, false), false);
  // No cursor before the drop: the server had nothing to replay against.
  assert.equal(needsResync(0, 5, true), true);
  // Within the backlog: the replay filled the hole.
  assert.equal(needsResync(700, 700, true), false);
  assert.equal(needsResync(700, 700 + REPLAY_BACKLOG, true), false);
  // Past the backlog, or a server that restarted with a fresh counter.
  assert.equal(needsResync(700, 700 + REPLAY_BACKLOG + 1, true), true);
  assert.equal(needsResync(700, 3, true), true);
});

test('file attachments preserve the native image vs host-reference contract', () => {
  assert.deepEqual(attachmentInput({ path: '/uploads/a.png', name: 'a.png', isImage: true }), { type: 'localImage', path: '/uploads/a.png' });
  const file = attachmentInput({ path: '/uploads/a.pdf', name: 'a[1].pdf', isImage: false });
  assert.equal(file.type, 'text');
  assert.match(file.text!, /^Attached file: \[a_1_\.pdf\]\(\/uploads\/a.pdf\)/);
});

const choice = (id: string, provider: string | null): ModelChoice => ({ id, label: id, provider });

test('Hermes model selection is pinned when starting a new thread', () => {
  const deepseek = choice('deepseek-v4.1-flash-expires-on-0910', 'hermes');
  assert.deepEqual(threadStartParams(deepseek, 'auto', null), { engine: 'hermes', model: deepseek.id });
  assert.equal(routeNeedsFreshThread('hermes-1', choice('cr/gpt-5.6-luna', 'hermes'), deepseek), true);
  assert.equal(routeNeedsFreshThread('hermes-1', deepseek, deepseek), false);
});

test('thread starts keep agent engines separate from direct proxy models', () => {
  assert.deepEqual(threadStartParams(choice('hermes-agent', 'hermes'), 'auto', '/work'), {
    engine: 'hermes',
  });
  assert.deepEqual(threadStartParams(choice('claude-code', 'claude'), 'read', '/work'), {
    engine: 'claude',
    engineMode: 'read',
    cwd: '/work',
  });

  const native = threadStartParams(choice('gpt-5.6-sol', null), 'auto', '/work');
  assert.equal(native.model, 'gpt-5.6-sol');
  assert.equal('modelProvider' in native, false);
  assert.equal('engine' in native, false);

  const direct = threadStartParams(choice('glm-5.3', 'farmproxy'), 'auto', '/work');
  assert.equal(direct.model, 'glm-5.3');
  assert.equal(direct.modelProvider, 'farmproxy');
  assert.equal('engine' in direct, false);
});

test('an unselected plain-chat route leaves model fields absent for server-side Hermes defaulting', () => {
  const params = threadStartParams(null, 'ask', null);
  assert.equal('engine' in params, false);
  assert.equal('model' in params, false);
  assert.equal('modelProvider' in params, false);
});

test('switching agent engines requires a visible fresh thread', () => {
  const hermes = choice('hermes-agent', 'hermes');
  const claude = choice('claude-code', 'claude');
  const native = choice('gpt-5.6', null);
  const direct = choice('glm-5.3', 'farmproxy');

  assert.equal(routeNeedsFreshThread('codex-1', native, hermes), true);
  assert.equal(routeNeedsFreshThread('hermes-1', hermes, direct), true);
  assert.equal(routeNeedsFreshThread('claude-1', claude, claude), false);
  assert.equal(routeNeedsFreshThread(null, hermes, hermes), false);
});

test('switching native and direct Codex providers requires a visible fresh thread', () => {
  const native = choice('gpt-5.6', null);
  const direct = choice('glm-5.3', 'farmproxy');

  assert.equal(routeNeedsFreshThread('codex-1', native, direct), true);
  assert.equal(routeNeedsFreshThread('codex-1', direct, native), true);
  assert.equal(routeNeedsFreshThread('codex-1', native, choice('gpt-5.5', null)), false);
  assert.equal(routeNeedsFreshThread('codex-1', direct, choice('glm-5.3-air', 'farmproxy')), false);
});

test('the helm default is adopted unless this device holds an explicit manual pick', () => {
  // Fresh device: nothing picked yet, follow the helm.
  assert.equal(shouldAdopt(false, false), true);
  // Already riding the default (a fresh thread reset back to it): keep following.
  assert.equal(shouldAdopt(false, true), true);
  assert.equal(shouldAdopt(true, true), true);
  // A route picked by hand survives a retry-promoted default arriving mid-session.
  assert.equal(shouldAdopt(true, false), false);
});

test('a replay gap re-reads the open thread silently: no hydrating skeleton, no conversation bump', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./useHelm.ts', import.meta.url), 'utf8');
  const onReady = src.slice(src.indexOf('onReady: ('), src.indexOf('onAuthLost:'));
  assert.match(onReady, /needsResync\(lastSeq, seq, reconnect\)\)\) void resyncThread\(threadId\)/);
  assert.doesNotMatch(onReady, /openThread\(/);
  const resync = src.slice(src.indexOf('const resyncThread = useCallback('), src.indexOf('}, []);', src.indexOf('const resyncThread = useCallback(')));
  assert.match(resync, /dispatch\(\{ t: 'hydrate', threadId: id, \.\.\.history \}\)/);
  assert.doesNotMatch(resync, /'hydrating'|'reset'/);
});

// ------------------------------------------------- terminal-owned sessions

test('tiller/sessions pushes are parsed by the GET path’s parser and replace the drawer list', async () => {
  const { parseClaudeSessions } = await import('./client.js');
  const { isUnsupportedMethod, terminalUserRow } = await import('./useHelm.js');
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./useHelm.ts', import.meta.url), 'utf8');
  const pump = src.slice(src.indexOf('const stop = subscribe('), src.indexOf('const onOnline ='));
  // Handled before the rAF queue: the list is state of its own, not a transcript event.
  const branch = pump.slice(pump.indexOf("event.method === 'tiller/sessions'"), pump.indexOf('queueRef.current.push(event)'));
  assert.match(branch, /setSessions\(parseClaudeSessions\(event\.params\)\)/);
  assert.match(branch, /sessionsPushedAt\.current = Date\.now\(\)/);
  assert.match(branch, /return;/);
  // A dropped stream forgets the push mark so the next drawer open re-reads.
  assert.match(pump, /sessionsPushedAt\.current = 0/);
  // Opening the drawer only fetches when nothing has been pushed on this connection.
  const refresh = src.slice(src.indexOf('const refreshSessions = useCallback('), src.indexOf('const openThread = useCallback('));
  assert.match(refresh, /if \(opts\?\.ifStale && sessionsPushedAt\.current > 0\) return;/);
  assert.match(refresh, /await listClaudeSessions\(\)/);

  // The push carries the exact GET body; older rows (no agent fields) parse as before.
  const rows = parseClaudeSessions({
    desktop: { available: true }, headedAgents: [],
    sessions: [
      { id: 'claude-abc', sessionId: 'abc', title: 'old row', cwd: '/w', updatedAt: 1700, size: 3, live: null, ours: false },
      {
        id: 'claude-def', sessionId: 'def', title: 'fallback', cwd: null, updatedAt: 1800, size: 0, ours: false, detached: false,
        live: { kind: 'interactive', state: null, name: 'tiller-3', wrapper: 'fable' },
        agentName: 'tiller-3', agentStatus: 'busy', agentStatusAt: 1_758_000_000_000, lastPrompt: 'fix\nthe test', model: 'fable-5-1', startedAt: 1_757_990_000,
      },
      { id: 'claude-ghi', agentStatus: 'sleeping' },
      { id: 42 }, null, 'junk',
    ],
  });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].agentName, null);
  assert.equal(rows[0].wrapper, null);
  assert.equal(rows[0].detached, false);
  assert.equal(rows[1].agentStatus, 'busy');
  assert.equal(rows[1].wrapper, 'fable', 'live.wrapper feeds the chip when the row has no wrapper of its own');
  assert.equal(rows[1].agentStatusAt, 1_758_000_000, 'ms stamps normalise to unix seconds');
  assert.equal(rows[1].startedAt, 1_757_990_000);
  assert.equal(rows[2].agentStatus, null, 'unknown status words are dropped, not rendered');
  assert.equal(rows[2].sessionId, 'claude-ghi');
  assert.equal(rows[2].title, '');
  assert.deepEqual(parseClaudeSessions(null), []);
  assert.deepEqual(parseClaudeSessions({ sessions: 'nope' }), []);

  // The steer fallback runs only for a helm that does not know the method.
  assert.equal(isUnsupportedMethod(new Error('The claude engine does not support turn/terminal-steer.')), true);
  assert.equal(isUnsupportedMethod(new Error('This is the original live terminal. Use Send now or interrupt; queued takeover is not supported.')), true);
  assert.equal(isUnsupportedMethod(new Error('Method not found')), true);
  assert.equal(isUnsupportedMethod(new Error('Claude handoff is in progress.')), false);
  assert.equal(isUnsupportedMethod(new Error('tmux pane is gone')), false);

  // The optimistic terminal row carries what the echo dedupe keys on.
  const row = terminalUserRow('c1', 'hi', 1000);
  assert.deepEqual(row, { type: 'userMessage', id: 'local-c1', clientId: 'c1', content: [{ type: 'text', text: 'hi' }], terminalInjected: true, sentAt: 1000 });
  const steer = src.slice(src.indexOf('const interruptAndSteer = useCallback('), src.indexOf('const takeOverClaude = useCallback('));
  assert.match(steer, /await steerTerminal\(threadId, trimmed, clientId\)/);
  assert.match(steer, /if \(!isUnsupportedMethod\(err\)\) throw err;/);
  assert.match(steer, /turn\/terminal-interrupt/);
  assert.match(steer, /await sendToTerminal\(threadId, trimmed, clientId\)/);
  const sendNow = src.slice(src.indexOf('const sendToTerminalNow = useCallback('), src.indexOf('const queueForTerminal = useCallback('));
  assert.match(sendNow, /dispatch\(\{ t: 'push', item: terminalUserRow\(clientId, trimmed\) \}\)/);
  assert.match(sendNow, /await sendToTerminal\(threadId, trimmed, clientId\)/);
  assert.match(sendNow, /t: 'terminalDelivery'/);
});

test('a draft stays with the conversation it was typed in', async () => {
  const { switchThreadDraft, THREAD_DRAFT_CAP } = await import('./useHelm.js');
  const drafts = new Map<string, string>();
  // Typing in a chat, then opening another: that one starts empty…
  assert.equal(switchThreadDraft(drafts, 'hermes-a', 'hermes-b', 'half a thought'), '');
  // …and coming back finds the words where they were left.
  assert.equal(switchThreadDraft(drafts, 'hermes-b', 'hermes-a', ''), 'half a thought');
  assert.equal(drafts.size, 0, 'a restored draft lives in the composer again, not twice');
  // A fresh chat keeps its own draft under the empty key.
  assert.equal(switchThreadDraft(drafts, null, 'hermes-a', 'new chat words'), '');
  assert.equal(switchThreadDraft(drafts, 'hermes-a', null, '   '), 'new chat words');
  for (let i = 0; i <= THREAD_DRAFT_CAP; i++) switchThreadDraft(drafts, `hermes-${i}`, 'hermes-x', `draft ${i}`);
  assert.equal(drafts.size, THREAD_DRAFT_CAP);
  assert.equal(drafts.has('hermes-0'), false, 'the oldest draft goes first');
});

test('re-pinning stays in the conversation; only another engine or provider needs a new one', async () => {
  const { canRepinThread } = await import('./useHelm.js');
  const qwen = choice('tiller-proxy::dashscope/qwen-3.8-flash', 'hermes');
  assert.equal(routeNeedsFreshThread('hermes-1', choice('hermes-agent', 'hermes'), qwen), true);
  assert.equal(canRepinThread('hermes-1', qwen), true);
  assert.equal(canRepinThread('hermes-1', null), true);
  assert.equal(canRepinThread('hermes-1', choice('claude-code', 'claude')), false);
  assert.equal(canRepinThread('codex-1', qwen), false);
  // The Hermes path keeps its own support flag: Codex refusing the method must not turn re-pins into new chats.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./useHelm.ts', import.meta.url), 'utf8');
  const setModel = src.slice(src.indexOf('const setModel = useCallback('), src.indexOf('const confirmRouteChange = useCallback('));
  const codexBranch = setModel.slice(setModel.indexOf('} else if (threadId && choice'), setModel.indexOf('setRouteChange(null);'));
  assert.match(codexBranch, /codexModelSetSupported\.current = false/);
  assert.doesNotMatch(codexBranch, /modelSetSupported/, 'the Codex branch never touches the Hermes flag');
  assert.match(setModel, /routeLabel: pinned\.routeLabel/);
});

test('a photo message folds into the helm\'s echo whichever lands first, and a retry carries its photos', async () => {
  const { INITIAL, reduce } = await import('./store.js');
  const { rowPhotos } = await import('./useHelm.js');
  const photo = { type: 'localImage', path: '/state/uploads/IMG_1.jpg' };
  const echo = { seq: 1, method: 'item/completed', params: { threadId: 'hermes-a', turnId: 'hermes-turn-c1', item: {
    type: 'userMessage', id: 'hermes-user-c1', clientId: 'c1', content: [{ type: 'text', text: 'what is this?' }, photo],
  } } };
  const local = { t: 'push' as const, item: { type: 'userMessage', id: 'local-c1', clientId: 'c1', content: [{ type: 'text', text: 'what is this?' }, photo] } };
  const open = { ...INITIAL, threadId: 'hermes-a' };
  // The echo first (the usual order for photos: the row waits for the helm's yes).
  const echoFirst = reduce(reduce(open, { t: 'events', events: [echo] }), local);
  assert.deepEqual(echoFirst.items.map((item) => item.id), ['hermes-user-c1']);
  // The local row first: the echo replaces it.
  const localFirst = reduce(reduce(open, local), { t: 'events', events: [echo] });
  assert.deepEqual(localFirst.items.map((item) => item.id), ['hermes-user-c1']);
  assert.deepEqual(rowPhotos(echoFirst.items[0]), [{ path: '/state/uploads/IMG_1.jpg', name: 'IMG_1.jpg', isImage: true }]);
  assert.deepEqual(rowPhotos({ type: 'userMessage', id: 'x', content: [{ type: 'text', text: 'no photo' }, { type: 'image', url: 'https://x/y.png' }] } as any), []);
});
