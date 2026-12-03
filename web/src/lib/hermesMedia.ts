/**
 * Hermes media references, mirrored from server/src/hermesMedia.ts.
 *
 * The helm rewrites a sealed Hermes message so every published file reads
 * `[Video](/hermes-media/<ref>.mp4)`; those refs are what `/api/fs/media`
 * serves. While the message is still streaming the text is the agent's own
 * (`https://hermes.example.invalid/files/clip.mp4` — or the lapsed `hermes.legacy.example.invalid` in older
 * transcripts — and `MEDIA:/root/.hermes/…`),
 * so the same mapping runs here to start the preview early, and so the
 * transcript never shows a bare link for something the helm can render.
 */
export const HERMES_MEDIA_PREFIX = '/hermes-media/';
const HERMES_FILES_HOSTS = ['https://hermes.example.invalid/files/', 'https://hermes.legacy.example.invalid/files/'];
const HERMES_FILES_HOST = '(?:' + HERMES_FILES_HOSTS.map((host) => host.replace(/[.\\/]/g, '\\$&')).join('|') + ')';
const MEDIA_EXT = 'png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|mp3|m4a|aac|wav|ogg|opus|flac';
const IMAGE = /\.(png|jpe?g|webp|gif|avif)$/i;
const VIDEO = /\.(mp4|webm|mov|m4v)$/i;
const AUDIO = /\.(mp3|m4a|aac|wav|ogg|opus|flac)$/i;
const IMAGE_ROOTS = ['.hermes/cache/images', '.hermes/work', 'served-files'];
const VIDEO_ROOTS = ['.hermes/cache/videos', '.hermes/work', 'served-files'];
const AUDIO_ROOTS = ['.hermes/cache/audio', '.hermes/cache/tts', '.hermes/work', 'served-files'];
const FILES_URL = new RegExp(`^${HERMES_FILES_HOST}([A-Za-z0-9_./-]+\\.(?:${MEDIA_EXT}))$`, 'i');
/** Bare gateway file URLs in prose; a query string means it is not a plain file. */
const FILES_URL_IN_TEXT = new RegExp(`${HERMES_FILES_HOST}[A-Za-z0-9_./-]+\\.(?:${MEDIA_EXT})(?![\\w/?#])`, 'gi');

function rootsFor(file: string): string[] {
  return IMAGE.test(file) ? IMAGE_ROOTS : VIDEO.test(file) ? VIDEO_ROOTS : AUDIO.test(file) ? AUDIO_ROOTS : [];
}

/** The opaque `/hermes-media/…` ref for a gateway file URL or workspace path; null outside the media roots. */
export function hermesMediaRef(value: string): string | null {
  const source = value.replace(FILES_URL, (_, rest: string) => '/root/served-files/' + rest);
  if (!/^\/[A-Za-z0-9_./-]+$/.test(source) || source.split('/').includes('..')) return null;
  const roots = rootsFor(source);
  if (roots.length === 0 || !new RegExp('/(?:' + roots.map((root) => root.replace(/\./g, '\\.')).join('|') + ')/.+$').test(source)) return null;
  // The source charset is ASCII, so btoa needs no UTF-8 step.
  const encoded = btoa(source).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return HERMES_MEDIA_PREFIX + encoded + source.slice(source.lastIndexOf('.')).toLowerCase();
}

export function isHermesMediaRef(value: string): boolean {
  return value.startsWith(HERMES_MEDIA_PREFIX);
}

/** Refs for every gateway file URL mentioned in prose, in order, without repeats. */
export function hermesMediaUrlRefs(text: string): string[] {
  const refs: string[] = [];
  for (const match of text.matchAll(FILES_URL_IN_TEXT)) {
    const ref = hermesMediaRef(match[0]);
    if (ref && !refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

/** A ref carries no file name; say what it is rather than showing the encoding. */
export function hermesMediaName(ref: string): string {
  const extension = ref.slice(ref.lastIndexOf('.') + 1).toLowerCase();
  return 'Generated media.' + extension;
}
