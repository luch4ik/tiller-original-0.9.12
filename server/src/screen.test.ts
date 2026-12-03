import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { findWaylandDisplay, LaptopScreen } from './screen.js';

/** A stand-in for wayvnc: listens on the unix socket it is given, greets like RFB, echoes. */
function fakeWayvnc(dir: string): string {
  const script = path.join(dir, 'fake-wayvnc.mjs');
  writeFileSync(script, `
    import net from 'node:net';
    const socket = process.argv.at(-1);
    net.createServer(c => { c.write('RFB 003.008\\n'); c.on('data', d => c.write(d)); }).listen(socket);
  `);
  const launcher = path.join(dir, 'wayvnc');
  writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(launcher, 0o700);
  return launcher;
}

test('a viewer reaches the screen server through a private socket, which stops after the last viewer', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-screen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const announced: number[] = [];
  const screen = new LaptopScreen({ runtimeDir: dir, waylandDisplay: () => 'wayland-1', command: fakeWayvnc(dir), idleStopMs: 200, announce: n => announced.push(n) });
  t.after(() => screen.stop());
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', viewer => void screen.attach(viewer));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { wss.close(); server.close(); });
  assert.equal(screen.running(), false, 'nothing runs before someone watches');

  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
  const frames: Buffer[] = [];
  client.on('message', data => frames.push(data as Buffer));
  await once(client, 'open');
  const until = async (check: () => boolean) => { const end = Date.now() + 5000; while (!check()) { assert.ok(Date.now() < end, 'timed out'); await new Promise(r => setTimeout(r, 20)); } };
  await until(() => Buffer.concat(frames).toString().includes('RFB 003.008'));
  assert.equal(screen.running(), true);
  assert.deepEqual(announced, [1], 'the laptop is told once when a view opens');
  client.send(Buffer.from([1, 2, 3]));
  await until(() => Buffer.concat(frames).includes(Buffer.from([1, 2, 3])));

  client.close();
  await until(() => screen.viewerCount() === 0);
  await until(() => !screen.running());
});

test('the screen server is found even when the helm started before the desktop session', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-wayland-'));
  try {
    assert.equal(findWaylandDisplay(dir, {}), null);
    const older = net.createServer().listen(path.join(dir, 'wayland-0'));
    const newer = net.createServer().listen(path.join(dir, 'wayland-1'));
    return Promise.all([once(older, 'listening'), once(newer, 'listening')]).then(() => {
      writeFileSync(path.join(dir, 'wayland-1.lock'), '');
      utimesSync(path.join(dir, 'wayland-0'), new Date(1000), new Date(1000));
      assert.equal(findWaylandDisplay(dir, {}), 'wayland-1');
      assert.equal(findWaylandDisplay(dir, { WAYLAND_DISPLAY: 'wayland-0' }), 'wayland-0');
      older.close(); newer.close();
    });
  } finally {
    setTimeout(() => rmSync(dir, { recursive: true, force: true }), 100);
  }
});

test('no desktop session means no screen, and a viewer is told why', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-screen-none-'));
  try {
    const screen = new LaptopScreen({ runtimeDir: dir, waylandDisplay: () => null });
    assert.equal(screen.available(), false);
    const closed: Array<[number, string]> = [];
    const viewer = { readyState: WebSocket.OPEN, once() {}, on() {}, close(code: number, reason: string) { closed.push([code, reason]); } };
    await screen.attach(viewer as unknown as WebSocket);
    assert.deepEqual(closed, [[1011, 'No desktop session on this laptop.']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
