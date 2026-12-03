import assert from 'node:assert/strict';
import test from 'node:test';
import { decisionFor, noticeFrom } from './protocol.js';

test('codexErrorInfo tags map onto notice kinds, including codex 0.163 additions', () => {
  const kind = (info: unknown) => noticeFrom('m', info).kind;
  assert.equal(kind('contextWindowExceeded'), 'context');
  assert.equal(kind('usageLimitExceeded'), 'rate-limit');
  assert.equal(kind('rateLimitExceeded'), 'rate-limit');
  assert.equal(kind('flexUnavailable'), 'overloaded');
  assert.equal(kind('tooManyDenials'), 'error');
  assert.equal(kind({ activeTurnNotSteerable: { turnKind: 'review' } }), 'not-steerable');
  assert.equal(kind(null), 'error');
  assert.equal(kind('somethingNewer'), 'error');
});

test('transport failures read the upstream HTTP status', () => {
  const kind = (info: unknown) => noticeFrom('m', info).kind;
  // Seen live on codex 0.163.0: a bad API key arrives as httpConnectionFailed + 401.
  assert.equal(kind({ httpConnectionFailed: { httpStatusCode: 401 } }), 'auth');
  assert.equal(kind({ responseStreamConnectionFailed: { httpStatusCode: 429 } }), 'rate-limit');
  assert.equal(kind({ responseTooManyFailedAttempts: { httpStatusCode: 503 } }), 'overloaded');
  assert.equal(kind({ responseStreamDisconnected: { httpStatusCode: null } }), 'error');
  assert.equal(kind({ httpConnectionFailed: null }), 'error');
});

test('decision words per request family', () => {
  assert.equal(decisionFor('item/commandExecution/requestApproval', 'session'), 'acceptForSession');
  assert.equal(decisionFor('mcpServer/elicitation/request', 'once'), 'accept');
  assert.equal(decisionFor('execCommandApproval', 'deny'), 'denied');
});
