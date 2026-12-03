import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import webpush from 'web-push';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createECDH,randomBytes} from 'node:crypto';
const curve=createECDH('prime256v1');curve.generateKeys();
const keys={p256dh:curve.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')};

process.env.TILLER_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), 'tiller-push-test-'));
// A local stand-in for the ntfy server, configured before push.ts reads its settings.
const published: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
let ntfyStatus = 200;
const ntfy = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => { published.push({ url: req.url ?? '', headers: req.headers, body }); res.statusCode = ntfyStatus; res.end('{}'); });
});
ntfy.listen(0, '127.0.0.1');
await once(ntfy, 'listening');
after(() => ntfy.close());
process.env.TILLER_NTFY_URL = `http://127.0.0.1:${(ntfy.address() as { port: number }).port}`;
process.env.TILLER_NTFY_TOPIC = 'tiller-test';
const { addSubscription, pushAll, pushEndpointAllowed, removeSubscription, subscriberCount } = await import('./push.js');

// Titles rode in a Title header, and header values are Latin-1: fetch threw on
// Hebrew, Cyrillic or an emoji before anything was sent, and the alert was lost.
test('ntfy publishes JSON, so any script or emoji in a title arrives intact', async () => {
  const title = 'תזכורת: позвонить маме 📞';
  assert.equal(await pushAll({ title, body: 'Сейчас', tag: 'tiller-approval' }), 1);
  const sent = published.at(-1)!;
  assert.equal(sent.url, '/');
  assert.equal(sent.headers['content-type'], 'application/json');
  assert.equal(sent.headers.title, undefined);
  assert.deepEqual(JSON.parse(sent.body), { topic: 'tiller-test', title, message: 'Сейчас', priority: 5, tags: ['tiller-approval'] });
  assert.equal(JSON.parse((await pushAll({ title: 'plain' }), published.at(-1)!.body)).priority, 3);
});

test('a refused publish counts as undelivered and is logged once until it recovers', async () => {
  const errors = console.error, logs = console.log;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try {
    ntfyStatus = 503;
    assert.equal(await pushAll({ title: 'one' }), 0);
    assert.equal(await pushAll({ title: 'two' }), 0);
    ntfyStatus = 200;
    assert.equal(await pushAll({ title: 'three' }), 1);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /ntfy publish failed: 503/);
    assert.match(lines[1], /recovered/);
  } finally { console.error = errors; console.log = logs; ntfyStatus = 200; }
});

test('web push failures are logged without the endpoint path; gone subscriptions are pruned', async () => {
  const errors = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  const send = webpush.sendNotification;
  const outcomes = new Map<string, number>([['ok', 201], ['gone', 410], ['broken', 500]]);
  (webpush as any).sendNotification = async (sub: { endpoint: string }) => {
    const status = outcomes.get(sub.endpoint.split('/').at(-1)!)!;
    if (status >= 400) throw Object.assign(new Error('Received unexpected response code'), { statusCode: status, body: 'push service said no' });
    return { statusCode: status };
  };
  try {
    for (const name of outcomes.keys()) assert.equal(addSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys }), true);
    assert.equal(await pushAll({ title: 'fan out' }), 2, 'ntfy and the healthy subscription');
    assert.equal(subscriberCount(), 2, 'the 410 subscription is gone');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /fcm\.googleapis\.com failed: 500 push service said no/);
    assert.ok(!lines[0].includes('/fcm/send/'));
  } finally {
    (webpush as any).sendNotification = send;
    console.error = errors;
    for (const name of outcomes.keys()) removeSubscription(`https://fcm.googleapis.com/fcm/send/${name}`);
  }
});

test('only browser push services can be registered as endpoints', () => {
  assert.equal(pushEndpointAllowed('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(pushEndpointAllowed('https://updates.push.services.mozilla.com/wpush/v2/x'), true);
  assert.equal(pushEndpointAllowed('https://web.push.apple.com/QAbc'), true);
  assert.equal(pushEndpointAllowed('https://db5p.notify.windows.com/w/?token=x'), true);
  assert.equal(pushEndpointAllowed('http://fcm.googleapis.com/fcm/send/abc'), false, 'plain http');
  assert.equal(pushEndpointAllowed('https://127.0.0.1:4173/api/rpc'), false, 'loopback');
  assert.equal(pushEndpointAllowed('https://evil.example/collect'), false);
  assert.equal(pushEndpointAllowed('https://user:user@example.invalid/x'), false, 'credentials');
  assert.equal(pushEndpointAllowed(42), false);
});

test('subscriptions are validated and bounded', () => {
  assert.equal(addSubscription({ endpoint: 'https://evil.example/x', keys: { p256dh: 'a', auth: 'b' } } as never), false);
  for (let i = 0; i < 40; i++) {
    assert.equal(addSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/${i}`, keys }), true);
  }
  assert.equal(subscriberCount(), 32);
});


test('notification links preserve workspace paths and open the exact conversation', async () => {
  const { notificationUrl } = await import('./push.js');
  const url = new URL(notificationUrl('https://tiller.test/workspace?other=kept', 'terminal-laptop-a'));
  assert.equal(url.pathname, '/workspace');
  assert.equal(url.searchParams.get('other'), 'kept');
  assert.equal(url.searchParams.get('thread'), 'terminal-laptop-a');
});
