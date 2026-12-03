/**
 * A background tab must not count as the owner watching: that silenced every turn notification
 * on the phone (2026-10-24 audit, finding 7). The stream names the tab and says whether it can be
 * seen; each change is reported, and a reconnect the browser made with a stale claim is corrected.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { presenceClientId, subscribe } from './client';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('the stream names this tab and reports when it is hidden or shown', async () => {
  const originalSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;
  const originalDocument = (globalThis as any).document;
  const urls: string[] = [];
  let source: any = null;
  class FakeSource extends EventTarget {
    static CLOSED = 2;
    static OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
    constructor(url: string) { super(); urls.push(url); source = this; }
    close() { this.readyState = 2; }
  }
  const posts: Array<{ path: string; body: any }> = [];
  const listeners = new Map<string, () => void>();
  const doc = {
    visibilityState: 'visible',
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener); },
    removeEventListener: (type: string) => { listeners.delete(type); },
  };
  (globalThis as any).document = doc;
  globalThis.EventSource = FakeSource as unknown as typeof EventSource;
  globalThis.fetch = (async (path: string, init: { body: string }) => {
    posts.push({ path, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  let stop: (() => void) | undefined;
  try {
    stop = subscribe(() => undefined, () => undefined);
    const url = new URL(urls[0], 'http://helm');
    const client = url.searchParams.get('client');
    assert.match(client ?? '', /^[A-Za-z0-9_-]{8,64}$/);
    assert.equal(url.searchParams.get('visible'), '1');

    doc.visibilityState = 'hidden';
    listeners.get('visibilitychange')!();
    await tick();
    assert.deepEqual(posts.at(-1), { path: '/api/presence', body: { client, visible: false } });

    // The browser's own reconnect still carries `visible=1`: its ready frame says otherwise.
    const before = posts.length;
    source.dispatchEvent(new MessageEvent('ready', { data: JSON.stringify({ seq: 3, bootId: 'boot-a' }) }));
    await tick();
    assert.equal(posts.length, before + 1);
    assert.deepEqual(posts.at(-1)!.body, { client, visible: false });

    doc.visibilityState = 'visible';
    listeners.get('visibilitychange')!();
    await tick();
    assert.deepEqual(posts.at(-1)!.body, { client, visible: true });
  } finally {
    stop?.();
    globalThis.EventSource = originalSource;
    globalThis.fetch = originalFetch;
    if (originalDocument === undefined) delete (globalThis as any).document; else (globalThis as any).document = originalDocument;
  }
});

test('presence ids fit what the helm accepts, and differ per tab', () => {
  const a = presenceClientId();
  const b = presenceClientId();
  assert.match(a, /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(a, b);
});
