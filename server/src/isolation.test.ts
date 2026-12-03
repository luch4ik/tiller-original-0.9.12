import test from 'node:test';
import assert from 'node:assert/strict';
import { apiPathVariant, isolatedEndpoint, isolatedRpc, sharedHomeEndpoint, PRIVATE_STT_MODELS, privateSttModelAllowed } from './isolation.js';
test('network TV controls stay owner-only even when other home devices are shared', () => {
  for (const method of ['GET', 'POST']) assert.equal(isolatedEndpoint(method, '/api/tv', true, true), false);
});

test('IR routes require the same explicit device grant and have no raw or learning surface', () => {
  for (const method of ['GET', 'POST']) {
    assert.equal(sharedHomeEndpoint(method, '/api/tuya/ir'), '/shared/ir');
    assert.equal(isolatedEndpoint(method, '/api/tuya/ir'), false);
    assert.equal(isolatedEndpoint(method, '/api/tuya/ir', true), true);
    assert.equal(isolatedEndpoint(method, '/api/tuya/ir/learn', true, true), false);
  }
  assert.equal(sharedHomeEndpoint('DELETE', '/api/tuya/ir'), null);
});
test('laptop naming settings remain owner-only even with device and gate grants', () => {
  for (const method of ['GET', 'POST']) {
    assert.equal(isolatedEndpoint(method, '/api/claude/session-naming', true, true), false);
    assert.equal(sharedHomeEndpoint(method, '/api/claude/session-naming'), null);
  }
});
test('private narration and call history have exact route grants', () => {
  for (const [method, route] of [['POST', '/api/realtime/transcript'], ['GET', '/api/realtime/workspace-progress'], ['GET', '/api/realtime/history'], ['POST', '/api/tools/narrate']]) {
    assert.equal(isolatedEndpoint(method, route), true);
    assert.equal(isolatedEndpoint(method, route + '/extra'), false);
    assert.equal(isolatedEndpoint('DELETE', route), false);
    assert.equal(isolatedEndpoint(method === 'GET' ? 'POST' : 'GET', route), false);
  }
});
test('private speech catalogue matches the broker allowlist exactly', () => {
  assert.deepEqual(PRIVATE_STT_MODELS, ['whisper-large-v3', 'whisper-large-v3-turbo']);
  assert.equal(privateSttModelAllowed('whisper-large-v3'), true);
  assert.equal(privateSttModelAllowed('whisper-large-v3-turbo'), true);
  for (const model of ['oai/whisper-1', 'owner-private', '', 'Whisper-large-v3']) {
    assert.equal(privateSttModelAllowed(model), false);
  }
});
test('private dictation permits only exact transcription endpoints', () => {
  assert.equal(isolatedEndpoint('POST', '/api/stt'), true);
  assert.equal(isolatedEndpoint('GET', '/api/studio/stt-models'), true);
  for (const route of ['/api/stt/extra', '/api/studio/state', '/api/gen/speech/extra', '/api/upload/extra']) {
    assert.equal(isolatedEndpoint('POST', route), false);
  }
  assert.equal(isolatedEndpoint('GET', '/api/stt'), false);
  assert.equal(isolatedEndpoint('POST', '/api/gen/speech'), true);
  assert.equal(isolatedEndpoint('GET', '/api/gen/speech'), false);
  assert.equal(isolatedEndpoint('POST', '/api/music/recognize'), true);
  assert.equal(isolatedEndpoint('GET', '/api/music/recognize'), false);
  assert.equal(isolatedEndpoint('POST', '/api/music/recognize/extra'), false);
});
test('private uploads and voice setup have exact boundaries', () => {
  for (const route of ['/api/upload', '/api/ping', '/api/realtime/ticket', '/api/realtime/call']) {
    assert.equal(isolatedEndpoint('POST', route), true);
    assert.equal(isolatedEndpoint('POST', route + '/extra'), false);
    assert.equal(isolatedEndpoint('DELETE', route), false);
  }
});
test('device sharing grants inventory, reports and verification, not owner access', () => {
  assert.equal(isolatedEndpoint('GET', '/api/tuya/devices', true), true);
  assert.equal(isolatedEndpoint('POST', '/api/tuya/command', true), true);
  assert.equal(isolatedEndpoint('GET', '/api/tuya/events', true), true);
  assert.equal(isolatedEndpoint('GET', '/api/tuya/shadow/0000000000000000000011', true), true);
  assert.equal(isolatedEndpoint('GET', '/api/tuya/shadow/../devices', true), false);
  assert.equal(isolatedEndpoint('GET', '/api/tuya/shadow/0000000000000000000011', false), false);
  for (const route of ['/api/tuya/history', '/api/home/gate/open', '/api/fs/list', '/api/studio/state', '/api/tuya/command/extra']) {
    assert.equal(isolatedEndpoint('GET', route, true), false);
    assert.equal(isolatedEndpoint('POST', route, true), false);
  }
  assert.equal(isolatedEndpoint('GET', '/api/tuya/command', true), false);
  assert.equal(isolatedEndpoint('POST', '/api/tuya/devices', true), false);
});
test('gate grants are independent and broker routing is exact', () => {
  assert.equal(isolatedEndpoint('GET', '/api/home/gates', false, true), true);
  assert.equal(isolatedEndpoint('POST', '/api/home/gate/open', false, true), true);
  for (const route of ['/api/home/gate/open/extra', '/api/home/gates/extra', '/api/fs/list', '/api/tuya/devices']) {
    assert.equal(isolatedEndpoint('GET', route, false, true), false);
    assert.equal(isolatedEndpoint('POST', route, false, true), false);
  }
  assert.equal(sharedHomeEndpoint('GET', '/api/tuya/shadow/0000000000000000000011'), '/shared/shadow/0000000000000000000011');
  assert.equal(sharedHomeEndpoint('POST', '/api/home/gate/open'), '/shared/gate/open');
  assert.equal(sharedHomeEndpoint('GET', '/api/home/gate/open'), null);
  assert.equal(sharedHomeEndpoint('POST', '/api/tuya/devices'), null);
  assert.equal(sharedHomeEndpoint('GET', '/api/tuya/shadow/0000000000000000000011/extra'), null);
});
test('isolated chat rejects owner controls and alternate API dialects', () => {
  for (const url of ['/api/home/gate/open', '/api/tuya/command', '/api/celsius/ws', '/api/studio/reflect-prepare/extra', '/api/gen/image/extra', '/api/notify']) {
    assert.equal(isolatedEndpoint('GET', url), false);
    assert.equal(isolatedEndpoint('POST', url), false);
  }
  assert.equal(isolatedEndpoint('GET', '/api/events'), true);
  assert.equal(isolatedEndpoint('POST','/api/gen/image'),true);
  assert.equal(isolatedEndpoint('POST','/api/gen/video'),true);
  assert.equal(isolatedEndpoint('GET','/api/gen/video/00000000-0000-0000-0000-000000000000'),true);
  assert.equal(isolatedEndpoint('POST','/api/studio/reflect-prepare'),true);
  assert.equal(isolatedEndpoint('GET','/api/calls'),true);
  assert.equal(isolatedEndpoint('GET','/api/push/key'),true);
  assert.equal(isolatedEndpoint('POST','/api/push/subscribe'),true);
  assert.equal(isolatedEndpoint('POST','/api/push/subscribe/extra'),false);
  assert.equal(isolatedEndpoint('POST', '/api/approvals/123'), true);
});
test('isolated RPC cannot fall through to terminals, coding engines or home controls', () => {
  for (const method of ['home/gate/open', 'command/exec', 'turn/terminal-send', 'model/list']) assert.equal(isolatedRpc(method, {}), false);
  assert.equal(isolatedRpc('thread/start', { engine: 'claude' }), false);
  assert.equal(isolatedRpc('thread/resume', { threadId: 'terminal-owner' }), false);
  assert.equal(isolatedRpc('thread/resume', { threadId: 'hermes-../owner' }), false);
  assert.equal(isolatedRpc('thread/start', { engine: 'hermes' }), true);
  assert.equal(isolatedRpc('turn/start', { threadId: 'hermes-private' }), true);
  // Steering the caller's OWN turn is the same authority as starting or
  // interrupting it — but it must still refuse a foreign thread id.
  assert.equal(isolatedRpc('turn/steer', { threadId: 'hermes-private' }), true);
  assert.equal(isolatedRpc('turn/steer', { threadId: 'terminal-owner' }), false);
  assert.equal(isolatedRpc('turn/steer', { threadId: 'hermes-../owner' }), false);
  assert.equal(isolatedRpc('thread/model/set', { threadId: 'hermes-private', model: null }), true);
  assert.equal(isolatedRpc('thread/model/set', { threadId: 'terminal-owner' }), false);
});
// The allowlist compared exact paths while Express matched routes without
// regard to case: `GET /API/home/gates` passed here as a "static" GET and then
// reached the owner's real handler on the private helm.
test('API spellings a router could accept never pass as static GETs', () => {
  for (const url of ['/API/home/gates', '/Api/claude/sessions', '/aPi/tuya/devices', '/%61pi/home/gates', '/%41PI/deploy/status',
    '//api/home/gates', '\\api\\home\\gates', '/api', '/API', '/%2Fapi/home/gates', '/%E0%A4%A']) {
    assert.equal(isolatedEndpoint('GET', url), false, url);
    assert.equal(isolatedEndpoint('HEAD', url), false, url);
    assert.equal(isolatedEndpoint('GET', url, true, true), false, url);
  }
  // Grants stay exact: a variant of a granted route is not the granted route.
  assert.equal(isolatedEndpoint('GET', '/API/home/gates', false, true), false);
  assert.equal(isolatedEndpoint('GET', '/api/home/gates', false, true), true);
  assert.equal(isolatedEndpoint('GET', '/API/events'), false);
  // The web app itself is still served.
  for (const url of ['/', '/index.html', '/assets/index-abc.js', '/apix', '/apiary/notes', '/settings/api']) {
    assert.equal(isolatedEndpoint('GET', url), true, url);
  }
  assert.equal(apiPathVariant('/api/rpc'), true);
  assert.equal(apiPathVariant('/assets/api/x.js'), false);
});
