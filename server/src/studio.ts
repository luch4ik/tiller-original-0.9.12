/**
 * Studio: modality wrappers over the ai-proxy. Every generation lands as a
 * file the media endpoint can stream, so the SPA never carries blobs.
 */
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const OUT_DIR = path.join(os.tmpdir(), 'tiller-uploads');

/** Delete generated files older than the retention window. Returns the count removed. */
export function cleanupStudioOutput(maxAgeMs = 7 * 24 * 60 * 60_000, now = Date.now()): number {
  let names: string[];
  try { names = readdirSync(OUT_DIR); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const file = path.join(OUT_DIR, name);
    try {
      if (now - statSync(file).mtimeMs > maxAgeMs) { unlinkSync(file); removed += 1; }
    } catch { /* raced with a concurrent read or delete */ }
  }
  return removed;
}

function outFile(ext: string): string {
  mkdirSync(OUT_DIR, { recursive: true });
  return path.join(OUT_DIR, `${randomUUID()}${ext}`);
}

async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  return `${res.status} ${text.slice(0, 200)}`;
}

/** POST /v1/images/generations → local png/jpg path. */
export async function generateImage(
  proxyUrl: string,
  prompt: string,
  model?: string,
): Promise<{ path: string }> {
  const res = await fetch(`${proxyUrl}/v1/images/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(180_000),
    // No default model — the proxy's default now routes to a verified pool
    // (Kolors via siliconflow, patched 2026-08-27).
    body: JSON.stringify({ prompt, n: 1, ...(model ? { model } : {}) }),
  });
  if (!res.ok) throw new Error(await readError(res));
  const body: any = await res.json();
  const first = body?.data?.[0] ?? {};
  if (first.b64_json) {
    const file = outFile('.png');
    writeFileSync(file, Buffer.from(first.b64_json, 'base64'));
    return { path: file };
  }
  if (first.url) {
    const img = await fetch(first.url, { signal: AbortSignal.timeout(120_000) });
    if (!img.ok) throw new Error(`fetch of generated image failed (${img.status})`);
    const ext = first.url.includes('.webp') ? '.webp' : first.url.includes('.jpg') ? '.jpg' : '.png';
    const file = outFile(ext);
    writeFileSync(file, Buffer.from(await img.arrayBuffer()));
    return { path: file };
  }
  throw new Error('provider returned neither b64_json nor url');
}

/** POST /v1/audio/speech → local mp3 path. */
export async function generateSpeech(
  proxyUrl: string,
  text: string,
  voice?: string,
  model?: string,
): Promise<{ path: string }> {
  const res = await fetch(`${proxyUrl}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      input: text.slice(0, 3000),
      ...(voice ? { voice } : {}),
      ...(model ? { model } : {}),
    }),
  });
  if (!res.ok) throw new Error(await readError(res));
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length < 200) throw new Error('provider returned no audio');
  const type = res.headers.get('content-type') ?? '';
  const file = outFile(type.includes('wav') ? '.wav' : type.includes('ogg') ? '.ogg' : '.mp3');
  writeFileSync(file, audio);
  return { path: file };
}

/** POST /v1/audio/transcriptions (multipart) → text. */
export async function transcribe(
  proxyUrl: string,
  audio: Buffer,
  name: string,
  model?: string,
  language?: string,
): Promise<{ text: string }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)]), name || 'audio.webm');
  // The proxy forwards to groq whisper, which requires a model field.
  form.append('model', model || 'whisper-large-v3');
  if (language) form.append('language', language);
  const res = await fetch(`${proxyUrl}/v1/audio/transcriptions`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(await readError(res));
  const body: any = await res.json().catch(async () => ({ text: '' }));
  const text = String(body?.text ?? '').trim();
  if (!text) throw new Error('empty transcription');
  return { text };
}

/** POST /v1/text_to_video (or image_to_video) → task id, then poll. */
export async function startVideo(
  proxyUrl: string,
  prompt: string,
  imagePath?: string,
  model?: string,
): Promise<{ taskId: string }> {
  const res = await fetch(`${proxyUrl}/v1/video/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
    // Seedance: the proven free route (whole shorts were made on it).
    // `async: true` queues a task; renders outlive any sane HTTP timeout.
    body: JSON.stringify({
      prompt,
      model: model || 'seedance2.5',
      async: true,
      ...(imagePath ? { image: imagePath } : {}),
    }),
  });
  if (!res.ok) throw new Error(await readError(res));
  const body: any = await res.json();
  const taskId = body?.id ?? body?.task_id ?? body?.tid;
  if (!taskId) throw new Error(`no task id in response: ${JSON.stringify(body).slice(0, 150)}`);
  return { taskId: String(taskId) };
}

/** Poll a video task; when a URL appears, pull it down to a local file. */
export async function pollVideo(
  proxyUrl: string,
  taskId: string,
): Promise<{ status: string; path?: string; error?: string }> {
  const res = await fetch(`${proxyUrl}/v1/video/tasks/${encodeURIComponent(taskId)}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) return { status: 'failed', error: await readError(res) };
  const body: any = await res.json();
  const status = String(body?.status ?? 'unknown').toLowerCase();
  if (status === 'failed') {
    return { status: 'failed', error: String(body?.error ?? 'failed').slice(0, 250) };
  }
  if (status !== 'succeeded') return { status: status || 'pending' };

  // Succeeded: the provider result is merged into the task body.
  const first = body?.data?.[0] ?? {};
  if (first.b64_json) {
    const file = outFile('.mp4');
    writeFileSync(file, Buffer.from(first.b64_json, 'base64'));
    return { status: 'done', path: file };
  }
  const url = first.url ?? body?.video_url ?? null;
  if (url) {
    const video = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!video.ok) return { status: 'failed', error: `download failed (${video.status})` };
    const file = outFile('.mp4');
    writeFileSync(file, Buffer.from(await video.arrayBuffer()));
    return { status: 'done', path: file };
  }
  return { status: 'failed', error: 'succeeded but no video payload' };
}
