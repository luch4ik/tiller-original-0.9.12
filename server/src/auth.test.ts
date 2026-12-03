import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeEnrollment, enrollmentTokenMatches, mintScopedToken, mintSessionToken, SESSION_TTL_MS, SessionEpoch, sessionIssuedAt, verifyScopedToken, verifySessionToken } from './auth.js';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('enrollment is consumed once, survives a new process, and stores no plaintext', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-enrollment-test-'));
  try {
    assert.equal(consumeEnrollment(dir, 'signing', 'one-time'), true);
    assert.equal(consumeEnrollment(dir, 'signing', 'one-time'), false);
    const probe = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `import {consumeEnrollment} from './server/src/auth.ts';process.stdout.write(String(consumeEnrollment(process.argv[1],'signing','one-time')));`, dir], { encoding: 'utf8' });
    assert.equal(probe, 'false');
    const file = path.join(dir, 'enrollment-used', readdirSync(path.join(dir, 'enrollment-used'))[0]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, 'utf8').includes('one-time'), false);
    assert.equal(consumeEnrollment(dir, 'signing', 'new-invite'), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('enrollment secret mints a distinct expiring session credential', () => {
  const enrollment = 'operator-enrollment-secret';
  const session = mintSessionToken(enrollment, 1_000, 5_000);

  assert.notEqual(session, enrollment);
  assert.equal(enrollmentTokenMatches(enrollment, enrollment), true);
  assert.equal(verifySessionToken(enrollment, enrollment, 1_001), false);
  assert.equal(verifySessionToken(enrollment, session, 1_001), true);
  assert.equal(verifySessionToken(enrollment, session, 6_000), false);
});

test('session credential rejects tampering and another server secret', () => {
  const session = mintSessionToken('secret-a', 1_000, 5_000);
  assert.equal(verifySessionToken('secret-b', session, 1_001), false);
  assert.equal(verifySessionToken('secret-a', `${session}x`, 1_001), false);
});

test('scoped tokens are a separate lane: never a session, never another scope', () => {
  const secret = 'shared-secret';
  const deploy = mintScopedToken(secret, 'deploy', 1_000, 60_000);
  assert.equal(verifyScopedToken(secret, deploy, 'deploy', 2_000), true);
  assert.equal(verifyScopedToken(secret, deploy, 'deploy', 61_001), false, 'expired');
  assert.equal(verifyScopedToken(secret, deploy, 'gate', 2_000), false, 'wrong scope');
  assert.equal(verifyScopedToken('other', deploy, 'deploy', 2_000), false, 'wrong secret');
  assert.equal(verifySessionToken(secret, deploy, 2_000), false, 'a deploy token is not a session');
  const session = mintSessionToken(secret, 1_000, 60_000);
  assert.equal(verifyScopedToken(secret, session, 'deploy', 2_000), false, 'a session is not a deploy token');
  assert.throws(() => mintScopedToken(secret, 'Deploy!'), /Invalid scope/);
});
test('shared home credentials cannot authenticate chats, deployment or each other', () => {
  for (const scope of ['home-gates', 'home-shadow']) {
    const token = mintScopedToken('owner-secret', scope, 1_000, 60_000);
    assert.equal(verifyScopedToken('owner-secret', token, scope, 2_000), true);
    assert.equal(verifySessionToken('owner-secret', token, 2_000), false);
    assert.equal(verifyScopedToken('owner-secret', token, 'deploy', 2_000), false);
    assert.equal(verifyScopedToken('owner-secret', token, scope === 'home-gates' ? 'home-shadow' : 'home-gates', 2_000), false);
    assert.equal(verifyScopedToken('private-secret', token, scope, 2_000), false);
    assert.equal(verifyScopedToken('owner-secret', token, scope, 61_000), false);
  }
});

test('the revocation epoch refuses sessions issued before it, short-lived ones included', () => {
  const now = 2_000_000_000_000;
  const old = mintSessionToken('signing', now - 3_600_000);
  const fresh = mintSessionToken('signing', now - 1_000);
  // The laptop hop mints one-minute tokens: an expiry-minus-30-days guess
  // would date them a month back and refuse every one after an epoch bump.
  const hop = mintSessionToken('signing', now - 1_000, 60_000);
  const epoch = now - 60_000;
  assert.equal(verifySessionToken('signing', old, now), true);
  assert.equal(verifySessionToken('signing', old, now, epoch), false);
  assert.equal(verifySessionToken('signing', fresh, now, epoch), true);
  assert.equal(verifySessionToken('signing', hop, now, epoch), true);
  assert.equal(sessionIssuedAt(fresh), now - 1_000);
  // Tokens minted before the issue time was recorded were all 30-day sessions.
  const legacyUnsigned = `ts1.${now + SESSION_TTL_MS - 5_000}.${'A'.repeat(24)}`;
  const legacy = `${legacyUnsigned}.${createHmac('sha256', 'signing').update(legacyUnsigned).digest('base64url')}`;
  assert.equal(sessionIssuedAt(legacy), now - 5_000);
  assert.equal(verifySessionToken('signing', legacy, now), true);
  assert.equal(verifySessionToken('signing', legacy, now, now - 10_000), true);
  assert.equal(verifySessionToken('signing', legacy, now, now - 1_000), false);
  // Still one opaque `ts1` credential to every client and to older verifiers.
  assert.equal(fresh.split('.').length, 4);
  assert.ok(fresh.startsWith('ts1.'));
});

test('the epoch comes from the environment or a state file, whichever is later', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-epoch-test-'));
  const errors = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => { logged.push(args.join(' ')); };
  try {
    let clock = 1_000;
    const epoch = new SessionEpoch(dir, { TILLER_SESSION_EPOCH_MS: '500' }, () => clock, 0);
    assert.equal(epoch.current(), 500);
    writeFileSync(path.join(dir, 'session-epoch.json'), '{"epochMs": 900}');
    assert.equal(epoch.current(), 900);
    writeFileSync(path.join(dir, 'session-epoch.json'), '700');
    assert.equal(epoch.current(), 700);
    // A damaged file keeps the last epoch rather than reopening revoked sessions.
    writeFileSync(path.join(dir, 'session-epoch.json'), '{"epochMs": "soon"');
    assert.equal(epoch.current(), 700);
    assert.equal(epoch.current(), 700);
    assert.equal(logged.length, 1);
    rmSync(path.join(dir, 'session-epoch.json'));
    assert.equal(epoch.current(), 500);
    // Re-read at most once per refresh interval.
    const cached = new SessionEpoch(dir, {}, () => clock, 5_000);
    assert.equal(cached.current(), 0);
    writeFileSync(path.join(dir, 'session-epoch.json'), '1200');
    assert.equal(cached.current(), 0);
    clock += 5_000;
    assert.equal(cached.current(), 1200);
  } finally { console.error = errors; rmSync(dir, { recursive: true, force: true }); }
});
