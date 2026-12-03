import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Same isolation as index.test.ts: importing the helm must not reach anything live.
const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-away-stream-test-'));
process.env.TILLER_STATE_DIR = stateDir;
process.env.TILLER_PROXY_URL = '';
process.env.TILLER_TUYA_URL = '';
process.env.TILLER_CLAUDE = '0';
process.env.TILLER_LAPTOP_URL = '';
process.env.TILLER_NTFY_URL = '';
process.env.TILLER_TOKEN = 'test-signing-secret-not-a-production-credential';
process.env.TILLER_ENROLLMENT_TOKEN = 'test-pairing-secret-not-a-production-credential';

after(() => {
  const vapidFile = path.join(stateDir, 'push-vapid.json');
  if (existsSync(vapidFile)) execFileSync('shred', ['-u', vapidFile]);
  rmSync(stateDir, { recursive: true, force: true });
});

const { app } = await import('./index.js');
const { mintSessionToken } = await import('./auth.js');

type Frame = { event: string; id?: string; data: string };

/** Read SSE frames until `until` says stop (or a deadline), then hang up. */
async function frames(url: string, headers: Record<string, string>, until: (frame: Frame, all: Frame[]) => boolean): Promise<Frame[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  const out: Frame[] = [];
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const lines = buffer.slice(0, end).split('\n');
        buffer = buffer.slice(end + 2);
        const field = (name: string) => lines.find((line) => line.startsWith(name + ':'))?.slice(name.length + 1).trim();
        const frame = { event: field('event') ?? 'message', id: field('id'), data: field('data') ?? '' };
        out.push(frame);
        if (until(frame, out)) return out;
      }
    }
    return out;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

test('the away stream replays the alert it missed while disconnected, and the pending list answers', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { Authorization: `Bearer ${mintSessionToken(process.env.TILLER_TOKEN!)}` };
  try {
    const stream = `${base}/api/events?only=tiller/notify,tiller/automations`;
    const first = await frames(stream, auth, (frame) => frame.event === 'ready');
    const ready = JSON.parse(first.at(-1)!.data);
    assert.equal(typeof ready.bootId, 'string');
    assert.equal(ready.resync, undefined);

    // An alert raised while the phone is away: nothing is listening right now.
    const raised = await fetch(`${base}/api/notify`, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Lights still on', body: 'Kitchen', tag: 'tiller-away-test' }),
    });
    assert.equal(raised.status, 200);

    // The phone resumes as it will after a process death: its persisted cursor, and the boot it belongs to.
    const cursor: Record<string, string> = ready.seq > 0 ? { 'Last-Event-ID': String(ready.seq) } : {};
    const resumed = await frames(`${stream}&bootId=${encodeURIComponent(ready.bootId)}`, { ...auth, ...cursor }, (frame) => frame.event === 'ready');
    const replayed = resumed.filter((frame) => frame.event === 'message').map((frame) => JSON.parse(frame.data));
    assert.deepEqual(replayed.map((event) => [event.method, event.params.tag]), [['tiller/notify', 'tiller-away-test']]);
    assert.equal(JSON.parse(resumed.at(-1)!.data).resync, undefined, 'a complete replay is not a resync');

    // A cursor from another boot gets this boot's alerts and is told to re-read the rest.
    const otherBoot = await frames(`${stream}&bootId=previous-boot`, { ...auth, 'Last-Event-ID': '7' }, (frame) => frame.event === 'ready');
    assert.equal(JSON.parse(otherBoot.at(-1)!.data).resync, true);
    assert.ok(otherBoot.some((frame) => frame.event === 'message' && JSON.parse(frame.data).params.tag === 'tiller-away-test'));

    const pending = await fetch(`${base}/api/notify/pending`, { headers: auth });
    assert.equal(pending.status, 200);
    assert.deepEqual(await pending.json(), { notifications: [] });
    assert.equal((await fetch(`${base}/api/notify/pending`)).status, 401);
  } finally {
    server.close();
  }
});
