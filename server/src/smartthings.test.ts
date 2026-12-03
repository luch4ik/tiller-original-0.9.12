import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import express from 'express';
import { ActionAudit, ActionKeyStore, ActionService, ActionSettingsStore, buildCatalog, type ActionExecutors, type DeviceRow } from './actions.js';
import type { HomeEvent } from './homeWatcher.js';
import { registerSmartThings, smartThingsUrl, stDevices, stRedirect, type SmartThingsConnector } from './smartthings.js';

const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-smartthings-'));
after(() => rmSync(stateDir, { recursive: true, force: true }));

// ------------------------------------------------------------------ fakes
/** v2 rows (docs/ops/DEVICES-API.md): the new single-gang Outside is dark, with the devices lane's reason. */
const ROWS: DeviceRow[] = [
  { id: '000000000000000000000f', name: 'Main light', category: 'kg', kind: 'switch', online: true, controllable: true,
    gangs: [{ code: 'switch_1', name: 'Kitchen' }, { code: 'switch_2', name: 'Living room' }], status: { switch_1: true, switch_2: false } },
  { id: '0000000000000000000019', name: 'bedroom light', category: 'kg', kind: 'switch', online: true, controllable: true,
    gangs: [{ code: 'switch_1', name: 'bedroom light' }], status: { switch_1: false } },
  { id: '0000000000000000000013', name: 'Outside', category: 'kg', kind: 'switch', online: false, controllable: false, status: {},
    gangs: [{ code: 'switch_1', name: 'Outside' }], reason: 'device_offline', reasonText: 'The gateway can’t reach this device.' },
  { id: '0000000000000000000015', name: 'Kitchen curtain', category: 'kg', kind: 'curtain', online: true, controllable: true, gangs: [], status: {} },
];
const tuyaCalls: unknown[][] = [];
const gateCalls: string[] = [];
const executors: ActionExecutors = {
  tuya: async (deviceId, code, value) => { tuyaCalls.push([deviceId, code, value]); return { status: 200, body: { ok: true, via: 'lan' } }; },
  gate: async gate => { gateCalls.push(gate); return { status: 'command-accepted', gate }; },
  bridgeUrl: '',
  goodbyeCommand: '',
  devices: async () => ({ devices: ROWS }),
};
const service = new ActionService(executors, new ActionKeyStore(path.join(stateDir, 'keys.json'), 'st-test-pepper-not-production'),
  new ActionSettingsStore(path.join(stateDir, 'settings.json')), new ActionAudit(path.join(stateDir, 'audit.jsonl')));

/** SmartThings' cloud, as far as the connector talks to it. */
const outbound: { url: string; body: any }[] = [];
let stateCallbackStatus = 204;
const fetcher = (async (url: string | URL, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? '{}'));
  outbound.push({ url: String(url), body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  if (String(url).endsWith('/oauth/token')) {
    return json({ headers: { schema: 'st-schema', version: '1.0', interactionType: 'accessTokenResponse', requestId: body.headers.requestId },
      callbackAuthentication: { tokenType: 'Bearer', accessToken: `cb-access-${outbound.length}`, refreshToken: 'cb-refresh', expiresIn: 86400 } });
  }
  if (String(url).endsWith('/device/events')) {
    const status = stateCallbackStatus;
    stateCallbackStatus = 204;
    return status === 204 ? new Response(null, { status: 204 }) : json({ error: 'expired' }, status);
  }
  return json({}, 404);
}) as typeof fetch;

let homeListener: ((events: HomeEvent[]) => void) | null = null;
const SESSION = 'st-session-token';
const app = express();
app.use(express.json());
const connector: SmartThingsConnector = registerSmartThings(app, {
  stateDir, service, fetcher,
  isSession: req => req.get('authorization') === `Bearer ${SESSION}`,
  publicUrl: () => 'https://tiller.example.invalid',
  onHomeEvents: listener => { homeListener = listener; },
});
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

async function call(method: string, url: string, init: { bearer?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}), ...init.headers };
  let body: string | undefined;
  if (init.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json); }
  if (init.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(init.form).toString(); }
  const response = await fetch(base + url, { method, headers, body, redirect: 'manual' });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, headers: response.headers, body: parsed };
}
const envelope = (interactionType: string, token: string | null, extra: Record<string, unknown> = {}) => ({
  headers: { schema: 'st-schema', version: '1.0', interactionType, requestId: `req-${interactionType}` },
  ...(token ? { authentication: { tokenType: 'Bearer', token } } : {}), ...extra,
});

/** Run the whole account-linking dance and return the issued tokens. */
async function link(gates: boolean) {
  const setup = (await call('GET', '/api/smartthings/setup', { bearer: SESSION })).body;
  const code = (await call('POST', '/api/smartthings/link-code', { bearer: SESSION, json: { gates } })).body.code as string;
  const redirect = 'https://c2c-eu.smartthings.com/oauth/callback';
  const authorized = await call('POST', '/api/smartthings/oauth/authorize', { form: { client_id: setup.clientId, redirect_uri: redirect, state: 'st-state-1', link_code: code.toLowerCase() } });
  assert.equal(authorized.status, 302);
  const location = new URL(authorized.headers.get('location')!);
  assert.equal(location.origin + location.pathname, redirect);
  assert.equal(location.searchParams.get('state'), 'st-state-1');
  const tokens = await call('POST', '/api/smartthings/oauth/token', { form: { grant_type: 'authorization_code', code: location.searchParams.get('code')!,
    client_id: setup.clientId, client_secret: setup.clientSecret, redirect_uri: redirect } });
  assert.equal(tokens.status, 200);
  return { setup, access: tokens.body.access_token as string, refresh: tokens.body.refresh_token as string, authCode: location.searchParams.get('code')! };
}

// ------------------------------------------------------------------ tests

test('only SmartThings hosts are accepted for redirects and callbacks', () => {
  assert.ok(stRedirect('https://c2c-us.smartthings.com/oauth/callback'));
  assert.ok(stRedirect('https://c2c-globald.smartthings.com/oauth/callback'), 'an undocumented region host still links');
  for (const bad of ['http://c2c-us.smartthings.com/oauth/callback', 'https://c2c-us.smartthings.com.evil.io/oauth/callback', 'https://evil.io/oauth/callback',
    'https://c2c-us.smartthings.com/oauth/callback?x=1', 'https://c2c-us.smartthings.com:444/oauth/callback', 'https://c2c-us.smartthings.com/other']) assert.equal(stRedirect(bad), false, bad);
  assert.equal(smartThingsUrl('https://c2c-us.smartthings.com/device/events'), 'https://c2c-us.smartthings.com/device/events');
  assert.equal(smartThingsUrl('https://169.254.169.254/latest'), null);
  assert.equal(smartThingsUrl('https://smartthings.com.attacker.net/x'), null);
});

test('device mapping: switches, shades, AC, a scene, gates only when allowed, never the TV', () => {
  const defs = buildCatalog({ devices: { ok: true, rows: ROWS }, tv: { ok: false, error: '' }, ir: { ok: false, error: '' }, ac: { ok: true, power: 'off', mode: 'heat' } },
    { tuya: true, bridge: true, gates: true, goodbye: false });
  const plain = stDevices(defs, false);
  assert.ok(plain.some(device => device.externalDeviceId === 'light.kitchen' && device.handler === 'c2c-switch'));
  assert.ok(plain.some(device => device.externalDeviceId === 'curtain.kitchen' && device.handler === 'c2c-shade-2'));
  assert.ok(plain.some(device => device.externalDeviceId === 'ac' && device.commands['st.switch:off'] === 'ac.off'));
  assert.ok(!plain.some(device => device.externalDeviceId.startsWith('gate.')));
  assert.ok(!plain.some(device => device.externalDeviceId.startsWith('tv')));
  assert.deepEqual(plain.find(device => device.externalDeviceId === 'light.living-room')!.source, { kind: 'gang', deviceId: '000000000000000000000f', code: 'switch_2' });
  assert.equal(plain.find(device => device.externalDeviceId === 'light.living-room')!.friendlyName, 'Living room light');
  assert.ok(plain.some(device => device.externalDeviceId === 'lights.all.off' && device.handler === 'c2c-scenes'));
  const gated = stDevices(defs, true).filter(device => device.externalDeviceId.startsWith('gate.'));
  assert.deepEqual(gated.map(device => [device.externalDeviceId, device.handler, device.commands['st.momentary:push']]),
    [['gate.btzet', 'c2c-stateless-button', 'gate.btzet'], ['gate.shlomi', 'c2c-stateless-button', 'gate.shlomi'], ['gate.trio', 'c2c-stateless-button', 'gate.trio']]);
});

test('setup is owner-only and the OAuth client secret is generated once and kept', async () => {
  assert.equal((await call('GET', '/api/smartthings/setup')).status, 401);
  assert.equal((await call('POST', '/api/smartthings/link-code', { json: {} })).status, 401);
  const setup = (await call('GET', '/api/smartthings/setup', { bearer: SESSION })).body;
  assert.equal(setup.webhookUrl, 'https://tiller.example.invalid/api/smartthings/schema');
  assert.equal(setup.authorizeUrl, 'https://tiller.example.invalid/api/smartthings/oauth/authorize');
  assert.equal(setup.tokenUrl, 'https://tiller.example.invalid/api/smartthings/oauth/token');
  assert.match(setup.clientId, /^tiller-st-[a-f0-9]{12}$/);
  assert.ok(setup.clientSecret.length >= 40);
  assert.equal(setup.smartThingsClientConfigured, false);
  assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'smartthings.json'), 'utf8')).oauthClient.secret, setup.clientSecret);
});

test('authorize page refuses strangers, escapes what it echoes, and burns codes after repeated guesses', async () => {
  const setup = (await call('GET', '/api/smartthings/setup', { bearer: SESSION })).body;
  assert.equal((await call('GET', `/api/smartthings/oauth/authorize?client_id=someone&response_type=code&redirect_uri=${encodeURIComponent('https://c2c-us.smartthings.com/oauth/callback')}&state=x`)).status, 400);
  assert.equal((await call('GET', `/api/smartthings/oauth/authorize?client_id=${setup.clientId}&response_type=code&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&state=x`)).status, 400);
  const page = await call('GET', `/api/smartthings/oauth/authorize?client_id=${setup.clientId}&response_type=code&redirect_uri=${encodeURIComponent('https://c2c-us.smartthings.com/oauth/callback')}&state=${encodeURIComponent('"><script>alert(1)</script>')}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.ok(!String(page.body).includes('<script>alert(1)</script>'));
  assert.ok(String(page.body).includes('&quot;&gt;&lt;script&gt;'));
  const good = (await call('POST', '/api/smartthings/link-code', { bearer: SESSION, json: {} })).body.code;
  const form = { client_id: setup.clientId, redirect_uri: 'https://c2c-us.smartthings.com/oauth/callback', state: 's' };
  assert.equal((await call('POST', '/api/smartthings/oauth/authorize', { form: { ...form, link_code: 'AAAA-AAAA' } })).status, 401);
  for (let i = 0; i < 9; i++) await call('POST', '/api/smartthings/oauth/authorize', { form: { ...form, link_code: `BAD${i}-CODE` } });
  assert.equal((await call('POST', '/api/smartthings/oauth/authorize', { form: { ...form, link_code: good } })).status, 401, 'ten misses burned the real code too');
});

test('token endpoint: client auth (post and basic), single-use codes, rotating refresh tokens', async () => {
  const { setup, access, refresh, authCode } = await link(false);
  assert.match(access, /^stA\./);
  const replay = await call('POST', '/api/smartthings/oauth/token', { form: { grant_type: 'authorization_code', code: authCode, client_id: setup.clientId, client_secret: setup.clientSecret } });
  assert.equal(replay.status, 400, 'an authorization code works once');
  assert.equal((await call('POST', '/api/smartthings/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: refresh, client_id: setup.clientId, client_secret: 'wrong' } })).status, 401);
  const basic = Buffer.from(`${setup.clientId}:${setup.clientSecret}`).toString('base64');
  const rotated = await call('POST', '/api/smartthings/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: refresh }, headers: { authorization: `Basic ${basic}` } });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.headers.get('cache-control'), 'no-store');
  assert.equal(rotated.body.token_type, 'Bearer');
  assert.equal(rotated.body.expires_in, 86400);
  assert.equal((await call('POST', '/api/smartthings/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: refresh }, headers: { authorization: `Basic ${basic}` } })).status, 400, 'the old refresh token is spent');
  const old = await call('POST', '/api/smartthings/schema', { json: envelope('discoveryRequest', access) });
  assert.equal(old.status, 401);
  assert.equal(old.body.globalError.errorEnum, 'INVALID-TOKEN');
  assert.equal((await call('POST', '/api/smartthings/schema', { json: envelope('discoveryRequest', rotated.body.access_token) })).status, 200);
});

test('discovery, state refresh and commands speak ST Schema and run through the action service', async () => {
  const { access } = await link(false);
  const discovery = await call('POST', '/api/smartthings/schema', { json: envelope('discoveryRequest', access) });
  assert.equal(discovery.status, 200);
  assert.deepEqual(discovery.body.headers, { schema: 'st-schema', version: '1.0', interactionType: 'discoveryResponse', requestId: 'req-discoveryRequest' });
  const kitchen = discovery.body.devices.find((device: any) => device.externalDeviceId === 'light.kitchen');
  assert.equal(kitchen.deviceHandlerType, 'c2c-switch');
  assert.equal(kitchen.manufacturerInfo.manufacturerName, 'Tiller');
  assert.ok(kitchen.manufacturerInfo.modelName);
  assert.ok(!discovery.body.devices.some((device: any) => device.externalDeviceId.startsWith('gate.')));
  assert.equal(discovery.body.requestGrantCallbackAccess, undefined, 'no SmartThings client configured yet');

  const refresh = await call('POST', '/api/smartthings/schema', { json: envelope('stateRefreshRequest', access,
    { devices: [{ externalDeviceId: 'light.kitchen', deviceCookie: {} }, { externalDeviceId: 'light.living-room' }, { externalDeviceId: 'light.outside' }, { externalDeviceId: 'curtain.kitchen' }] }) });
  assert.equal(refresh.body.headers.interactionType, 'stateRefreshResponse');
  const byId = Object.fromEntries(refresh.body.deviceState.map((row: any) => [row.externalDeviceId, row]));
  assert.deepEqual(byId['light.kitchen'].states.map((row: any) => [row.capability, row.attribute, row.value]),
    [['st.healthCheck', 'healthStatus', 'online'], ['st.switch', 'switch', 'on']]);
  assert.equal(byId['light.living-room'].states.find((row: any) => row.capability === 'st.switch').value, 'off');
  assert.equal(byId['light.outside'].deviceError[0].errorEnum, 'DEVICE-OFFLINE');
  assert.equal(byId['light.outside'].deviceError[0].detail, 'The gateway can’t reach this device.', 'the devices lane’s reason reaches SmartThings');
  assert.equal(byId['light.outside'].states[0].value, 'offline');
  assert.equal(byId['curtain.kitchen'].states.find((row: any) => row.attribute === 'windowShade').value, 'unknown');

  const command = await call('POST', '/api/smartthings/schema', { json: envelope('commandRequest', access, { devices: [
    { externalDeviceId: 'light.kitchen', deviceCookie: {}, commands: [{ component: 'main', capability: 'st.switch', command: 'off', arguments: [] }] },
    { externalDeviceId: 'curtain.kitchen', commands: [{ component: 'main', capability: 'st.windowShade', command: 'open' }] },
    { externalDeviceId: 'light.bedroom', commands: [{ component: 'main', capability: 'st.switchLevel', command: 'setLevel', arguments: [80] }] },
    { externalDeviceId: 'gate.btzet', commands: [{ component: 'main', capability: 'st.momentary', command: 'push' }] },
  ] }) });
  assert.equal(command.status, 200);
  assert.equal(command.body.headers.interactionType, 'commandResponse');
  const result = Object.fromEntries(command.body.deviceState.map((row: any) => [row.externalDeviceId, row]));
  assert.equal(result['light.kitchen'].states.find((row: any) => row.capability === 'st.switch').value, 'off');
  assert.equal(result['curtain.kitchen'].states.find((row: any) => row.attribute === 'windowShade').value, 'open');
  assert.equal(result['light.bedroom'].deviceError[0].errorEnum, 'CAPABILITY-NOT-SUPPORTED');
  assert.equal(result['gate.btzet'].deviceError[0].errorEnum, 'DEVICE-DELETED', 'a link without gates is not offered the gate');
  assert.deepEqual(tuyaCalls.slice(-2), [['000000000000000000000f', 'switch_1', false], ['0000000000000000000015', 'control', 'open']]);
  assert.equal(gateCalls.length, 0);
  const audit = service.audit.recent(10);
  assert.ok(audit.some(row => row.actionId === 'light.kitchen.off' && row.source === 'smartthings' && row.principal.startsWith('smartthings:')));
});

test('a link made with "allow gates" can push the gate, through the shared opener, budgeted and audited', async () => {
  const { access } = await link(true);
  const discovery = await call('POST', '/api/smartthings/schema', { json: envelope('discoveryRequest', access) });
  assert.ok(discovery.body.devices.some((device: any) => device.externalDeviceId === 'gate.shlomi' && device.deviceHandlerType === 'c2c-stateless-button'));
  const pushed = await call('POST', '/api/smartthings/schema', { json: envelope('commandRequest', access, { devices: [
    { externalDeviceId: 'gate.shlomi', commands: [{ component: 'main', capability: 'st.momentary', command: 'push' }] }] }) });
  assert.equal(pushed.body.deviceState[0].deviceError, undefined);
  assert.deepEqual(gateCalls, ['shlomi']);
  assert.ok(service.audit.recent(5).some(row => row.actionId === 'gate.shlomi' && row.outcome === 'ok' && row.source === 'smartthings'));
});

test('grantCallbackAccess exchanges the code with SmartThings, then live events become stateCallbacks (with one token refresh)', async () => {
  const { access } = await link(false);
  const refused = await call('POST', '/api/smartthings/schema', { json: envelope('grantCallbackAccess', access, {
    callbackAuthentication: { grantType: 'authorization_code', scope: 'callback_access', code: 'abc', clientId: 'st-client-id-123' },
    callbackUrls: { oauthToken: 'https://c2c-eu.smartthings.com/oauth/token', stateCallback: 'https://c2c-eu.smartthings.com/device/events' } }) });
  assert.equal(refused.status, 400, 'no SmartThings client configured yet');
  assert.equal((await call('POST', '/api/smartthings/setup', { bearer: SESSION, json: { stClientId: 'st-client-id-123', stClientSecret: 'st-client-secret-xyz' } })).status, 200);
  const evil = await call('POST', '/api/smartthings/schema', { json: envelope('grantCallbackAccess', access, {
    callbackAuthentication: { grantType: 'authorization_code', code: 'abc', clientId: 'st-client-id-123' },
    callbackUrls: { oauthToken: 'https://attacker.example/token', stateCallback: 'https://c2c-eu.smartthings.com/device/events' } }) });
  assert.equal(evil.status, 400);
  assert.equal(outbound.length, 0, 'nothing was sent to a non-SmartThings host');
  const wrongClient = await call('POST', '/api/smartthings/schema', { json: envelope('grantCallbackAccess', access, {
    callbackAuthentication: { grantType: 'authorization_code', code: 'abc', clientId: 'another-client' },
    callbackUrls: { oauthToken: 'https://c2c-eu.smartthings.com/oauth/token', stateCallback: 'https://c2c-eu.smartthings.com/device/events' } }) });
  assert.equal(wrongClient.body.globalError.errorEnum, 'INVALID-CLIENT');
  const granted = await call('POST', '/api/smartthings/schema', { json: envelope('grantCallbackAccess', access, {
    callbackAuthentication: { grantType: 'authorization_code', scope: 'callback_access', code: 'the-code', clientId: 'st-client-id-123' },
    callbackUrls: { oauthToken: 'https://c2c-eu.smartthings.com/oauth/token', stateCallback: 'https://c2c-eu.smartthings.com/device/events' } }) });
  assert.equal(granted.status, 200);
  assert.equal(granted.body.headers.interactionType, 'grantCallbackAccess');
  const exchange = outbound.at(-1)!;
  assert.equal(exchange.url, 'https://c2c-eu.smartthings.com/oauth/token');
  assert.equal(exchange.body.headers.interactionType, 'accessTokenRequest');
  assert.deepEqual(exchange.body.callbackAuthentication, { grantType: 'authorization_code', code: 'the-code', clientId: 'st-client-id-123', clientSecret: 'st-client-secret-xyz' });

  // A wall switch flipped: one stateCallback per linked account with callbacks.
  stateCallbackStatus = 401;
  homeListener!([{ id: 1, ts: 1795890000000, deviceId: '000000000000000000000f', name: 'Main light', code: 'switch_2', value: true, kind: 'report', physical: true, source: 'lan', key: 'k' }]);
  await new Promise(resolve => setTimeout(resolve, 50));
  const events = outbound.filter(row => row.url.endsWith('/device/events'));
  assert.equal(events.length, 2, 'a 401 refreshes the callback token and retries once');
  const refreshCall = outbound.find(row => row.body.headers?.interactionType === 'refreshAccessTokens')!;
  assert.deepEqual(refreshCall.body.callbackAuthentication, { grantType: 'refresh_token', refreshToken: 'cb-refresh', clientId: 'st-client-id-123', clientSecret: 'st-client-secret-xyz' });
  const sent = events.at(-1)!.body;
  assert.equal(sent.headers.interactionType, 'stateCallback');
  assert.equal(sent.authentication.tokenType, 'Bearer');
  assert.notEqual(sent.authentication.token, events[0].body.authentication.token, 'the retry carries the refreshed token');
  assert.deepEqual(sent.deviceState, [{ externalDeviceId: 'light.living-room', states: [{ component: 'main', capability: 'st.switch', attribute: 'switch', value: 'on', timestamp: 1795890000000 }] }]);
  const discovery = await call('POST', '/api/smartthings/schema', { json: envelope('discoveryRequest', access) });
  assert.equal(discovery.body.requestGrantCallbackAccess, undefined, 'callbacks are in place');
});

test('interactionResult needs no token; integrationDeleted forgets the link; unknown types are refused', async () => {
  const result = await call('POST', '/api/smartthings/schema', { json: { ...envelope('interactionResult', null), originatingInteractionType: 'discoveryResponse',
    globalError: { errorEnum: 400, detail: 'manufacturerInfo, manufacturerName/modelName missing' } } });
  assert.equal(result.status, 200);
  const { access } = await link(false);
  const odd = await call('POST', '/api/smartthings/schema', { json: envelope('frobnicateRequest', access) });
  assert.equal(odd.body.globalError.errorEnum, 'INVALID-INTERACTION-TYPE');
  assert.equal((await call('POST', '/api/smartthings/schema', { json: { headers: { schema: 'other' } } })).status, 400);
  const deleted = await call('POST', '/api/smartthings/schema', { json: envelope('integrationDeleted', access) });
  assert.equal(deleted.status, 204);
  const after = await call('POST', '/api/smartthings/schema', { json: envelope('discoveryRequest', access) });
  assert.equal(after.body.globalError.errorEnum, 'INVALID-TOKEN');
  assert.ok(connector.store.grants().length <= 5, 'links are capped');
});

test('a retried commandRequest (same SmartThings requestId) replays the run instead of pushing the gate again', async () => {
  const { access } = await link(true);
  const push = (requestId: string) => call('POST', '/api/smartthings/schema', { json: { ...envelope('commandRequest', access, { devices: [
    { externalDeviceId: 'gate.trio', commands: [{ component: 'main', capability: 'st.momentary', command: 'push' }, { component: 'main', capability: 'st.momentary', command: 'push' }] }] }),
    headers: { schema: 'st-schema', version: '1.0', interactionType: 'commandRequest', requestId } } });
  const before = gateCalls.length;
  const first = await push('9b2f7c1e-1111-4a5b-8c9d-000000000001');
  assert.equal(first.body.deviceState[0].deviceError, undefined);
  assert.equal(gateCalls.length, before + 1, 'two pushes in one request are one run');
  const retry = await push('9b2f7c1e-1111-4a5b-8c9d-000000000001');
  assert.equal(retry.body.deviceState[0].deviceError, undefined, 'the retry is answered with the first result');
  assert.equal(gateCalls.length, before + 1, 'the retry did not reach PalGate');
  await push('9b2f7c1e-2222-4a5b-8c9d-000000000002');
  assert.equal(gateCalls.length, before + 2, 'a new SmartThings request runs');
});

test('a malformed Basic credential is an invalid client, and unauthenticated interactionResult floods are not logged line by line', async () => {
  const bad = Buffer.from('%E0%A4%A:secret').toString('base64');
  const refused = await call('POST', '/api/smartthings/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: 'stR.x' }, headers: { authorization: `Basic ${bad}` } });
  assert.equal(refused.status, 401);
  assert.equal(refused.body.error, 'invalid_client');
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    for (let i = 0; i < 25; i++) {
      const answer = await call('POST', '/api/smartthings/schema', { json: { ...envelope('interactionResult', null), originatingInteractionType: 'x'.repeat(500), globalError: { detail: 'spam' } } });
      assert.equal(answer.status, 200);
    }
  } finally { console.warn = original; }
  assert.ok(warnings.length <= 5, `logged ${warnings.length} lines for 25 reports`);
  assert.ok(warnings.every(line => line.length < 450), 'each line stays bounded');
});
