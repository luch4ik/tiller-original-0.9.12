import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenFromInput } from './pairing.js';

test('a pasted pairing link yields its token; a bare token passes through', () => {
  assert.equal(tokenFromInput('  abc123  '), 'abc123');
  assert.equal(tokenFromInput('https://tiller.example.online/?token=s3cr3t'), 's3cr3t');
  assert.equal(tokenFromInput('https://tiller.example.online/chat?x=1&token=t0k'), 't0k');
  // A link without a token is left for the helm to reject with its own words.
  assert.equal(tokenFromInput('https://tiller.example.online/'), 'https://tiller.example.online/');
});
