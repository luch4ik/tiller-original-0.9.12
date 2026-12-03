import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VideoJobs } from './videoJobs.js';
import { GenerationError } from './workspaceGeneration.js';

const accepted = (id: string) => Response.json({ id });

test('a corrupt jobs file is set aside instead of crash-looping the helm at boot', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-video-jobs-'));
  const quiet = console.error;
  console.error = () => {};
  try {
    const file = path.join(dir, 'video-jobs.json');
    writeFileSync(file, '{"half-written": ');
    const jobs = new VideoJobs(file, 'https://proxy.test/v1');
    assert.deepEqual((jobs as any).jobs, {});
    assert.ok(readdirSync(dir).some((name) => name.startsWith('video-jobs.json.corrupt-')));
  } finally {
    console.error = quiet;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider failures keep their real status instead of a generic 502', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-video-jobs-'));
  try {
    for (const [answer, status] of [[429, 429], [400, 400], [500, 502], ['offline', 503]] as const) {
      const fetcher = (async () => {
        if (answer === 'offline') throw new TypeError('fetch failed');
        return new Response('{}', { status: answer });
      }) as unknown as typeof fetch;
      const error = await new VideoJobs(path.join(dir, `jobs-${answer}.json`), 'https://proxy.test/v1', '', fetcher)
        .start({ prompt: 'a lighthouse', model: 'seedance2.5' }).catch((e) => e);
      assert.ok(error instanceof GenerationError, String(answer));
      assert.equal(error.status, status, String(answer));
      assert.match(error.message, /no model fallback/);
    }
    const invalid = await new VideoJobs(path.join(dir, 'jobs.json'), 'https://proxy.test/v1').start({ prompt: '', model: 'seedance2.5' }).catch((e) => e);
    assert.equal(invalid.status, 400);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a provider hiccup while polling leaves the job pending; a failed render frees its quota slot', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-video-jobs-'));
  try {
    let poll: () => Response | Promise<Response> = () => Response.json({ status: 'RUNNING' });
    let started = 0;
    const fetcher = (async (_url: string, init: any) => init?.method === 'POST' ? accepted('up-' + ++started) : poll()) as unknown as typeof fetch;
    const jobs = new VideoJobs(path.join(dir, 'jobs.json'), 'https://proxy.test/v1', '', fetcher);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push((await jobs.start({ prompt: 'clip ' + i, model: 'seedance2.5' })).taskId);
    const full = await jobs.start({ prompt: 'one too many', model: 'seedance2.5' }).catch((e) => e);
    assert.equal(full.status, 429);
    for (const hiccup of [() => new Response('', { status: 503 }), () => new Response('', { status: 429 }), () => { throw new TypeError('socket hang up'); }]) {
      poll = hiccup;
      assert.deepEqual(await jobs.poll(ids[0]), { status: 'pending' });
    }
    poll = () => Response.json({ status: 'FAILED' });
    assert.deepEqual(await jobs.poll(ids[0]), { status: 'failed' });
    // The failure is remembered (no further upstream call) and no longer counts.
    poll = () => { throw new Error('a settled failure is not polled again'); };
    assert.deepEqual(await jobs.poll(ids[0]), { status: 'failed' });
    assert.ok((await jobs.start({ prompt: 'the retry', model: 'seedance2.5' })).taskId);
    // A job the provider no longer knows is a failure too, and survives a restart as one.
    poll = () => new Response('', { status: 404 });
    assert.deepEqual(await jobs.poll(ids[1]), { status: 'failed' });
    const restored = new VideoJobs(path.join(dir, 'jobs.json'), 'https://proxy.test/v1', '', fetcher);
    assert.deepEqual(await restored.poll(ids[1]), { status: 'failed' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
