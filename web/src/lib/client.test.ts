import test from 'node:test';
import assert from 'node:assert/strict';
import { invalidateModelCatalog, modelCatalog, reflectPresets, sttModels, resumeThread } from './client';
import { INITIAL, reduce } from './store';

test('live terminal hydration preserves its title and model instead of the cloud route', async () => {
  const original = globalThis.fetch;
  try {
    const threadId = 'terminal-laptop-example';
    globalThis.fetch = async () => new Response(JSON.stringify({ result: { thread: {
      id: threadId, title: 'codex-work', routeLabel: 'Live Codex · codex-work',
      readOnly: true, turns: [], terminal: { available: true, kind: 'tmux' },
    } } }));
    const history = await resumeThread(threadId);
    const state = reduce({ ...INITIAL, threadId }, { t: 'hydrate', threadId, ...history });
    assert.equal(state.threadName, 'codex-work');
    assert.equal(state.routeLabel, 'Live Codex · codex-work');
    assert.equal(state.readOnly, true);
    assert.equal(reduce(state, { t: 'hydrating', threadId: 'cloud-next' }).routeLabel, null);
    assert.equal(reduce(state, { t: 'reset', cwd: null }).routeLabel, null);
  } finally { globalThis.fetch = original; }
});

test('settings APIs reject forbidden and malformed payloads before they reach render state', async () => {
  const original = globalThis.fetch;
  try {
    for (const status of [403, 502]) {
      globalThis.fetch = async () => new Response(JSON.stringify({error: 'Unavailable'}), {status});
      await assert.rejects(reflectPresets, /unavailable/);
      await assert.rejects(sttModels, /unavailable/);
    }
    globalThis.fetch = async () => new Response('{}');
    await assert.rejects(reflectPresets, /Invalid/);
    await assert.rejects(sttModels, /Invalid/);
    globalThis.fetch = async () => new Response(JSON.stringify({presets: [], model: null, provider: null}));
    assert.deepEqual(await reflectPresets(), {presets: [], model: null, provider: null});
  } finally { globalThis.fetch = original; }
});

test('the model catalogue caches per scope and never caches a failed response', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  const model = (id: string) => ({ id, label: id, provider: null });
  try {
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ error: 'down' }), { status: 502 });
    };
    assert.deepEqual(await modelCatalog('routes'), { models: [], proxy: null, suggested: null, error: "Can't reach your helm to load models." });
    assert.equal(calls.length, 1);

    globalThis.fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      const models = url.includes('scope=routes') ? [model('hermes-agent')] : [model('hermes-agent'), model('gpt-5.6')];
      return new Response(JSON.stringify({ models, proxy: null, suggested: models[0] }));
    };
    // The 502 was not cached: the routes scope fetches again and succeeds.
    assert.equal((await modelCatalog('routes')).models.length, 1);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /scope=routes/);
    // The full scope is a different entry, so a routes hit cannot stand in for it.
    assert.equal((await modelCatalog()).models.length, 2);
    assert.equal(calls.length, 3);
    assert.doesNotMatch(calls[2], /scope=/);
    // Both now come from cache.
    assert.equal((await modelCatalog('routes')).models.length, 1);
    assert.equal((await modelCatalog()).models.length, 2);
    assert.equal(calls.length, 3);
  } finally { globalThis.fetch = original; }
});

test('invalidating the routes catalogue refetches that scope only and picks up the hermes default pin', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  const model = (id: string) => ({ id, label: id, provider: null });
  let pinned = false;
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      const models = url.includes('scope=routes') ? [model('hermes-agent')] : [model('hermes-agent'), model('gpt-5.6')];
      const hermesDefault = pinned
        ? { model: 'cr/gpt-5.6-luna', env: 'deepseek-v4.1', pinned: true, since: 1700000000000, reason: 'retry completed' }
        : { model: 'deepseek-v4.1', env: 'deepseek-v4.1', pinned: false };
      return new Response(JSON.stringify({ models, proxy: null, suggested: models[0], hermesDefault }));
    };
    invalidateModelCatalog(); // start clean regardless of earlier tests
    assert.equal((await modelCatalog('routes')).hermesDefault?.pinned, false);
    assert.equal((await modelCatalog()).hermesDefault?.pinned, false);
    assert.equal(calls.length, 2);

    // The helm pins a new default; only the routes scope is dropped.
    pinned = true;
    invalidateModelCatalog('routes');
    const routes = await modelCatalog('routes');
    assert.equal(calls.length, 3);
    assert.match(calls[2], /scope=routes/);
    assert.deepEqual(routes.hermesDefault, {
      model: 'cr/gpt-5.6-luna', env: 'deepseek-v4.1', pinned: true, since: 1700000000000, reason: 'retry completed',
    });
    // The full scope was untouched: still the cached, unpinned answer, no fetch.
    assert.equal((await modelCatalog()).hermesDefault?.pinned, false);
    assert.equal(calls.length, 3);

    // No argument drops every scope.
    invalidateModelCatalog();
    assert.equal((await modelCatalog()).hermesDefault?.pinned, true);
    assert.equal((await modelCatalog('routes')).hermesDefault?.pinned, true);
    assert.equal(calls.length, 5);

    // A malformed or missing hermesDefault is simply absent, never a half-object.
    invalidateModelCatalog('routes');
    globalThis.fetch = async () => new Response(JSON.stringify({ models: [], proxy: null, suggested: null, hermesDefault: { pinned: true } }));
    assert.equal('hermesDefault' in (await modelCatalog('routes')), false);
  } finally {
    invalidateModelCatalog();
    globalThis.fetch = original;
  }
});

test('a ping or message restores online state after an EventSource blip', async () => {
  const { subscribe } = await import('./client');
  const original = globalThis.EventSource;
  let source: FakeSource | null = null;
  class FakeSource extends EventTarget {
    static CLOSED = 2;
    static OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
    constructor() { super(); source = this; }
    close() { this.readyState = 2; }
  }
  globalThis.EventSource = FakeSource as unknown as typeof EventSource;
  let stop: (() => void) | undefined;
  try {
    const statuses: boolean[] = [];
    let seen = 0;
    stop = subscribe(() => seen++, status => statuses.push(status));
    const active = source! as FakeSource;
    active.onerror?.();
    active.dispatchEvent(new Event('ping'));
    active.onerror?.();
    active.onmessage?.({ data: JSON.stringify({ seq: 1, method: 'turn/started', params: {} }), lastEventId: '1' });
    assert.deepEqual(statuses, [false, true, false, true]);
    assert.equal(seen, 1);
  } finally { stop?.(); globalThis.EventSource = original; }
});
