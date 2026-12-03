import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, afterEach } from 'node:test';
import { UploadStore } from './uploads.js';

const stateDir = mkdtempSync(path.join(tmpdir(), 'tiller-hermes-upload-test-'));
process.env.TILLER_STATE_DIR = stateDir;
process.env.TILLER_HERMES_KEY = 'test-only-key';
process.env.TILLER_HERMES_URL = 'http://127.0.0.1:8642';
process.env.TILLER_HERMES_UPLOAD_URL = 'http://127.0.0.1:8081/';
delete process.env.TILLER_ISOLATED_CHAT;
const { prepareHermesInput, HermesEngine } = await import('./hermes.js');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
after(() => { rmSync(stateDir, { recursive: true, force: true }); });

test('separate upload listener receives attachment bytes while chat stays on the gateway', async () => {
  const uploads = new UploadStore(path.join(stateDir, 'uploads'));
  const bytes = Buffer.from('upload-route-fixture');
  const photo = uploads.put(bytes, 'photo.png');
  const engine = new HermesEngine();
  (engine as any).clarifies.set(9, { id: 9, threadId: 'hermes-photo', runId: 'photo-run', clarifyId: 'photo-question' });
  const requests: string[] = [];
  globalThis.fetch = async (url, init) => {
    requests.push(String(url));
    if (init?.method === 'PUT') {
      assert.equal(String(url), 'http://127.0.0.1:8081/' + path.basename(photo.path));
      assert.equal(init.redirect, 'error');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-only-key');
      assert.deepEqual(Buffer.from(init.body as Uint8Array), bytes);
      return Response.json({ url: 'https://hermes.test/files/photo.png' });
    }
    assert.equal(String(url), 'http://127.0.0.1:8642/v1/runs/photo-run/clarify');
    assert.match(JSON.parse(String(init?.body)).response, /attachment: https:\/\/hermes.test\/files\/photo.png/);
    return Response.json({ ok: true });
  };
  const input = await prepareHermesInput([{ type: 'localImage', path: photo.path }], uploads);
  await engine.resolveClarify(9, input);
  assert.equal(requests.length, 2);
  globalThis.fetch = async () => new Response('Not found', { status: 404 });
  await assert.rejects(prepareHermesInput([{ type: 'localImage', path: photo.path }], uploads), /upload failed \(HTTP 404\)/);
});

test('uploaded images reach the main run as native content alongside text and document references', async () => {
  const uploads = new UploadStore(path.join(stateDir, 'native-uploads'));
  const photo = uploads.put(Buffer.from('native-image-fixture'), 'photo.jpg');
  const doc = uploads.put(Buffer.from('document-fixture'), 'notes.txt');
  const engine = new HermesEngine();
  let submitted: any;
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'PUT') return Response.json({ url: 'https://hermes.test/files/' + path.basename(String(url)) });
    if (String(url).endsWith('/messages')) return Response.json({ data: [] });
    assert.equal(String(url), 'http://127.0.0.1:8642/v1/runs');
    submitted = JSON.parse(String(init?.body));
    return Response.json({ error: { message: 'test stops before an agent is started' } }, { status: 400 });
  };
  const input = await prepareHermesInput([
    { type: 'text', text: 'Describe this picture using these notes.' },
    { type: 'localImage', path: photo.path },
    { type: 'text', text: `Attached file: [notes.txt](${doc.path})\nThis is a host-file reference; use file tools.` },
  ], uploads);
  await engine.startTurn('hermes-native-image', input, 'native-image', 'tiller-proxy::chosen-vision-model', { contextEvidence: 'context-fixture' });
  assert.equal(submitted.model, 'chosen-vision-model');
  assert.equal(submitted.require_model_lock, true);
  assert.equal(submitted.input.length, 1);
  assert.equal(submitted.input[0].role, 'user');
  const parts = submitted.input[0].content;
  // Inline, not the upload URL: DeepSeek's own API cannot fetch from the gateway host.
  assert.deepEqual(parts.filter((p: any) => p.type === 'image_url'), [
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + Buffer.from('native-image-fixture').toString('base64') } },
  ]);
  assert.ok(parts.some((p: any) => p.text === '(attachment: https://hermes.test/files/' + path.basename(photo.path) + ')'), 'tools keep the URL handle');
  assert.ok(parts.some((p: any) => p.text?.includes(path.basename(doc.path))));
  assert.ok(parts.some((p: any) => p.text?.includes('context-fixture')));
  assert.deepEqual(parts.slice(0, -1), input, 'context injection preserves the prepared image blocks');
});

test('reopened multimodal user messages retain their caption and image reference', async () => {
  const content = [
    { type: 'text', text: 'What is this?' },
    { type: 'text', text: '(attachment: https://hermes.test/files/photo.jpg)' },
    { type: 'image_url', image_url: { url: 'https://hermes.test/files/photo.jpg' } },
  ];
  globalThis.fetch = async () => Response.json({ data: [{ role: 'user', content }] });
  const thread = await new HermesEngine().resume('hermes-native-history');
  assert.equal(thread.turns.length, 1);
  const item = (thread.turns[0] as any).items[0];
  assert.equal(item.type, 'userMessage');
  assert.deepEqual(item.content, [
    { type: 'text', text: 'What is this?' },
    { type: 'image', url: 'https://hermes.test/files/photo.jpg' },
  ], 'reopening keeps the caption and one image without displaying duplicate attachment plumbing');
});

test('reopened inline photos show the upload URL once, never the base64 payload', async () => {
  const content = [
    { type: 'text', text: 'What is this?' },
    { type: 'text', text: '(attachment: https://hermes.test/files/photo.jpg)' },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + Buffer.from('inline').toString('base64') } },
  ];
  globalThis.fetch = async () => Response.json({ data: [{ role: 'user', content }] });
  const thread = await new HermesEngine().resume('hermes-inline-history');
  assert.deepEqual((thread.turns[0] as any).items[0].content, [
    { type: 'text', text: 'What is this?' },
    { type: 'image', url: 'https://hermes.test/files/photo.jpg' },
  ]);
});
