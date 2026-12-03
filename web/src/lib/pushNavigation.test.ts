import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('notification clicks reopen the named thread in an existing or new tab', async () => {
  const handlers: Record<string, (event: any) => void> = {};
  let notification: any;
  let windows: any[] = [];
  let opened: string | null = null;
  let pending: Promise<unknown> | undefined;
  const messages: any[] = [];
  let focused = false;
  const self = {
    location: { origin: 'https://tiller.example' },
    addEventListener: (type: string, handler: (event: any) => void) => { handlers[type] = handler; },
    registration: { showNotification: async (_title: string, options: any) => { notification = options; } },
    clients: { matchAll: async () => windows, openWindow: async (url: string) => { opened = url; } },
  };
  runInNewContext(readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8'), { self, URL });
  const waitUntil = (promise: Promise<unknown>) => { pending = promise; };
  handlers.push({ data: { json: () => ({ title: 'Approval', tag: 'tiller-approval-hermes-example-9', threadId: 'hermes-example' }) }, waitUntil });
  await pending;
  assert.equal(notification.renotify, true);
  assert.equal(notification.data.url, '/?thread=hermes-example');
  const click = { notification: { ...notification, close() {} }, waitUntil };
  handlers.notificationclick(click);
  await pending;
  assert.equal(opened, '/?thread=hermes-example');
  windows = [{ url: 'https://tiller.example/', postMessage: (data: any) => messages.push(data), focus: async () => { focused = true; } }];
  handlers.notificationclick(click);
  await pending;
  assert.equal(focused, true);
  assert.equal(messages[0].type, 'tiller:open-thread');
  assert.equal(messages[0].threadId, 'hermes-example');
});
