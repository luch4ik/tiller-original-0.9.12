/**
 * Presence decides whether a finished turn notifies the phone. An open stream used to count by
 * itself: a background web tab or an idle desktop app silenced every turn notification
 * (2026-10-24 audit, finding 7).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Presence, presenceRoute } from './presence.js';

const anyWatching = (presence: Presence, streams: ReturnType<Presence['open']>[]) => streams.some((stream) => presence.watching(stream));

test('a stream that names no client counts while open — the installed Android app and older tabs', () => {
  const presence = new Presence();
  assert.equal(presence.watching(presence.open({}, true)), true);
  assert.equal(presence.watching(presence.open({ client: 'bad id!' }, true)), true, 'a malformed id is no client at all');
  assert.equal(presence.watching(presence.open({}, false)), false, 'background listeners never count');
  assert.equal(presence.watching(presence.open({ client: 'tab-aaaaaaaa', visible: '1' }, false)), false);
});

test('a hidden tab or an idle desktop is nobody watching; its report flips it back', () => {
  const presence = new Presence();
  const tab = presence.open({ client: 'tab-aaaaaaaa', visible: '1' }, true);
  const desktop = presence.open({ client: 'desk-bbbbbbbb', visible: '0' }, true);
  assert.equal(presence.watching(tab), true);
  assert.equal(presence.watching(desktop), false, 'the connect says the desktop window is not in use');
  assert.equal(presence.report('tab-aaaaaaaa', false), true);
  assert.equal(anyWatching(presence, [tab, desktop]), false, 'turn notifications reach the phone now');
  assert.equal(presence.report('desk-bbbbbbbb', true), true);
  assert.equal(anyWatching(presence, [tab, desktop]), true);
});

test("a reconnect's claim is the client's state now; a reconnect that makes none keeps the report", () => {
  const presence = new Presence();
  presence.report('tab-aaaaaaaa', false);
  assert.equal(presence.watching(presence.open({ client: 'tab-aaaaaaaa' }, true)), false, 'no claim: the last report stands');
  assert.equal(presence.watching(presence.open({ client: 'tab-aaaaaaaa', visible: '1' }, true)), true);
  assert.equal(presence.watching(presence.open({ client: 'new-cccccccc' }, true)), true, 'an unknown client with no claim is in view');
});

test('reports are validated and the map stays bounded', () => {
  const presence = new Presence();
  assert.equal(presence.report('short', true), false);
  assert.equal(presence.report('tab-aaaaaaaa', 'yes'), false);
  assert.equal(presence.report(42, true), false);
  const first = presence.open({ client: 'client-00000', visible: '0' }, true);
  for (let i = 1; i <= 600; i++) presence.report(`client-${String(i).padStart(5, '0')}`, true);
  assert.equal(presence.watching(first), true, 'the oldest report was forgotten: back to the default');
});

test('POST /api/presence answers 204, and 400 for a malformed report', () => {
  const presence = new Presence();
  const route = presenceRoute(presence);
  const answer = (body: unknown) => {
    const res: any = { code: 0, body: null as unknown, status(code: number) { this.code = code; return this; }, json(value: unknown) { this.body = value; return this; }, end() { return this; } };
    route({ body } as any, res);
    return res;
  };
  assert.equal(answer({ client: 'tab-aaaaaaaa', visible: false }).code, 204);
  assert.equal(presence.watching(presence.open({ client: 'tab-aaaaaaaa' }, true)), false);
  assert.equal(answer({ client: 'tab-aaaaaaaa' }).code, 400);
  assert.equal(answer(undefined).code, 400);
});

test('a private workspace may say whether its own tab is in view', async () => {
  const { isolatedEndpoint } = await import('./isolation.js');
  assert.equal(isolatedEndpoint('POST', '/api/presence'), true);
  assert.equal(isolatedEndpoint('GET', '/api/presence'), false);
  assert.equal(isolatedEndpoint('POST', '/api/presence/extra'), false);
});
