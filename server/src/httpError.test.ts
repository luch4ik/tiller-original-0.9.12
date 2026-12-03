import assert from 'node:assert/strict';
import test from 'node:test';
import { errorResponse, HttpError } from './httpError.js';
import { codexError } from './appserver.js';

test('an HttpError keeps its status, code and retry advice', () => {
  assert.deepEqual(errorResponse(new HttpError(409, 'busy', true, 'Claude is still working.')),
    { status: 409, body: { error: 'Claude is still working.', code: 'busy', retryable: true } });
  assert.equal(new HttpError(404, 'not_found', false).message, 'not found');
});

test('anything else is an upstream failure that must not be blindly retried', () => {
  assert.deepEqual(errorResponse(new Error('gateway said no')), { status: 502, body: { error: 'gateway said no', code: 'upstream_error', retryable: false } });
  assert.equal(errorResponse('plain string').status, 502);
});

test('body-parser rejections keep their 4xx', () => {
  const tooLarge = Object.assign(new Error('request entity too large'), { status: 413, type: 'entity.too.large' });
  assert.deepEqual(errorResponse(tooLarge), { status: 413, body: { error: 'Request body too large.', code: 'too_large', retryable: false } });
  const malformed = Object.assign(new Error('Unexpected token'), { status: 400, type: 'entity.parse.failed' });
  assert.deepEqual(errorResponse(malformed).body.code, 'entity_parse_failed');
});

test('codex errors map to what a client can act on', () => {
  assert.equal(codexError({ code: -32600, message: 'thread not found: abc' }).status, 404);
  assert.equal(codexError({ code: -32602, message: 'invalid params' }).status, 400);
  assert.equal(codexError({ code: -32603, message: 'internal' }).status, 502);
  assert.equal(codexError({ message: 'no rollout found for thread id abc' }).status, 502);
});
