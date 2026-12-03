import test from 'node:test';
import assert from 'node:assert/strict';
import {recognizeMusic, musicResult} from './music.js';
test('music rejects empty and oversized clips before upstream', async () => {
  await assert.rejects(recognizeMusic('http://unused', Buffer.alloc(0)));
  await assert.rejects(recognizeMusic('http://unused', Buffer.alloc(2*1024*1024+1)));
});
test('music strips provider metadata and distinguishes no match', async () => {
  const fetcher = (async () => Response.json({title:'Song', artist:'Artist', secret:'hidden'})) as typeof fetch;
  assert.deepEqual(await recognizeMusic('http://test',Buffer.from('clip'),fetcher),{title:'Song',artist:'Artist'});
  const empty = (async () => Response.json({title: null, artist: null})) as typeof fetch;
  assert.deepEqual(await recognizeMusic('http://test',Buffer.from('clip'),empty),{title:null,artist:null});
});

test('provider failures and malformed responses are not reported as no match', async () => {
  for (const body of [{}, null, [], {error: 'provider failure'}, {title: 42, artist: null}, {title: 'Song'}]) {
    const fetcher = (async () => Response.json(body)) as typeof fetch;
    await assert.rejects(recognizeMusic('http://test', Buffer.from('clip'), fetcher));
  }
});

test('recognition fields are bounded and blank titles cannot become phantom matches', () => {
  assert.deepEqual(musicResult({title: '   ', artist: 'Artist'}), {title: null, artist: null});
  assert.deepEqual(musicResult({title: ' Song ', artist: ' Artist ', token: 'not-returned'}), {title: 'Song', artist: 'Artist'});
  assert.equal(musicResult({title: 'x'.repeat(1000), artist: null}).title?.length, 300);
});

test('a provider outage sends one request with no retry', async () => {
  let calls = 0;
  const fetcher = (async () => { calls++; return new Response('', {status: 503}); }) as typeof fetch;
  await assert.rejects(recognizeMusic('http://test', Buffer.from('clip'), fetcher));
  assert.equal(calls, 1);
});
