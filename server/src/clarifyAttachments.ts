import { UploadStore } from './uploads.js';

/** Clarification accepts only indexed photo uploads, never arbitrary host paths. */
export function clarifyInput(answer: unknown, attachments: unknown, uploads: UploadStore) {
  if (typeof answer !== 'string' || answer.length > 100_000) throw new Error('Invalid clarification answer.');
  const files = attachments === undefined ? [] : attachments;
  if (!Array.isArray(files) || files.length > 20) throw new Error('Attach at most 20 photos.');
  let total = 0;
  const paths = files.map(file => {
    if (typeof file !== 'string' || !/\.(png|jpe?g|webp|gif|avif|heic|heif)$/i.test(file)) throw new Error('Clarification attachments must be photos.');
    total += uploads.read(file).length;
    if (total > 50 * 1024 * 1024) throw new Error('Attachments exceed 50 MiB.');
    return file;
  });
  const text = answer.trim() || (paths.length ? 'Please inspect the attached photo(s) to answer your question.' : '');
  if (!text) throw new Error('Write an answer or attach a photo.');
  return { text, paths, input: [{ type: 'text', text }, ...paths.map(path => ({ type: 'localImage', path }))] };
}

export function localClarifyAnswer(text: string, paths: string[]): string {
  return [text, ...paths.map(file => `Attached photo (use your image/file reading tool to inspect): ${JSON.stringify(file)}`)].join('\n');
}
