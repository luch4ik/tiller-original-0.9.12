import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const PREFIX = '/hermes-media/';
const IMAGE = /\.(png|jpe?g|webp|gif|avif)$/i;
const VIDEO = /\.(mp4|webm|mov|m4v)$/i;
const AUDIO = /\.(mp3|m4a|aac|wav|ogg|opus|flac)$/i;
const MEDIA_EXT = 'png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|mp3|m4a|aac|wav|ogg|opus|flac';
const LIMIT = 64_000_000;
const mediaLimit = (file: string) => VIDEO.test(file) ? LIMIT : AUDIO.test(file) ? 32_000_000 : 16_000_000;
export type HermesMediaKind = 'Image' | 'Video' | 'Audio';
export function hermesMediaKind(file: string): HermesMediaKind | null {
  return IMAGE.test(file) ? 'Image' : VIDEO.test(file) ? 'Video' : AUDIO.test(file) ? 'Audio' : null;
}
/**
 * Workspace-owned media roots, per kind. Only media extensions pass, so the
 * documents, credentials and scripts beside them under `.hermes/work` or
 * `served-files` stay denied; the agent publishes stills, clips and
 * voice-overs from all of these, not just the generation caches.
 */
const IMAGE_ROOTS = ['.hermes/cache/images', '.hermes/work', 'served-files'];
const VIDEO_ROOTS = ['.hermes/cache/videos', '.hermes/work', 'served-files'];
const AUDIO_ROOTS = ['.hermes/cache/audio', '.hermes/cache/tts', '.hermes/work', 'served-files'];
function rootsFor(file: string): string[] {
  return IMAGE.test(file) ? IMAGE_ROOTS : VIDEO.test(file) ? VIDEO_ROOTS : AUDIO.test(file) ? AUDIO_ROOTS : [];
}
function allowedDirectory(file: string): boolean {
  const roots = rootsFor(file);
  return roots.length > 0 && new RegExp('/(?:' + roots.map(root => root.replace(/[.]/g, '\\.')).join('|') + ')/.+$').test(file);
}

/** The gateway publishes `~/served-files` at `/files/` on its public host: hermes.example.invalid now,
 *  hermes.legacy.example.invalid (lapsed 2026-11-17) in older transcripts. */
const FILES_HOSTS = [...new Set(['https://hermes.example.invalid', 'https://hermes.legacy.example.invalid', (process.env.TILLER_HERMES_URL ?? '').replace(/\/$/, '')].filter(Boolean))];
const FILES_URL = new RegExp('^(?:' + FILES_HOSTS.map(host => host.replace(/[.\\/+?^$()[\]{}|]/g, '\\$&')).join('|') + ')/files/([A-Za-z0-9_./-]+)$');
/** A served-files URL as the gateway's own absolute path; anything else unchanged. */
export function hermesServedFilePath(value: string): string {
  const match = value.match(FILES_URL);
  return match ? '/root/served-files/' + match[1] : value;
}

/** Opaque virtual host paths keep older native and web artifact viewers working. */
export function hermesImagePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const source = hermesServedFilePath(value);
  if (!/^\/[A-Za-z0-9_./-]+$/.test(source) || source.split('/').includes('..') || !allowedDirectory(source)) return null;
  return PREFIX + Buffer.from(source).toString('base64url') + path.extname(source).toLowerCase();
}

/**
 * Every way the agent names a published file becomes one `[Kind](ref)` link
 * the clients preview inline: `MEDIA:` tags, markdown images and links, and
 * bare or `<…>` URLs on the gateway's own files host. A source outside the
 * media roots is left exactly as written.
 */
const HOST_ALT = FILES_HOSTS.map(host => host.replace(/[.\\/+?^$()[\]{}|]/g, '\\$&')).join('|');
const SOURCE = `((?:\\/|(?:${HOST_ALT})\\/files\\/)[A-Za-z0-9_./-]+\\.(?:${MEDIA_EXT}))`;
const TAGGED = new RegExp(`(?:MEDIA:\\s*|!\\[[^\\]\\n]*\\]\\()${SOURCE}\\)?`, 'gi');
const LINKED = new RegExp(`(?<!!)\\[([^\\]\\n]*)\\]\\(${SOURCE}\\)`, 'gi');
const BARE_URL = new RegExp(`(?<![\\w/(\\]"'=])<?((?:${HOST_ALT})\\/files\\/[A-Za-z0-9_./-]+\\.(?:${MEDIA_EXT}))>?(?![\\w/?#])`, 'gi');
export function hermesDisplayText(text: string): string {
  const link = (source: string, label?: string) => {
    const ref = hermesImagePath(source);
    return ref ? `[${label || hermesMediaKind(source)}](${ref})` : null;
  };
  return text
    .replace(TAGGED, (whole, source) => link(source) ?? whole)
    .replace(LINKED, (whole, label, source) => link(source, label.trim()) ?? whole)
    .replace(BARE_URL, (whole, source) => link(source) ?? whole);
}

export function isHermesMediaPath(value: string): boolean { return value.startsWith(PREFIX); }

/** Same validation runs on either host. No arbitrary file or URL proxy. */
export async function readHermesImage(file: string, root = homedir()): Promise<Buffer> {
  const resolved = await realpath(file);
  const roots = rootsFor(resolved).map(dir => path.join(root, dir));
  // Resolve the file, not just its spelling: nested output folders are valid,
  // but symlinks and sibling-prefix paths must not escape this workspace.
  const contained = roots.some(dir => {
    const relative = path.relative(dir, resolved);
    return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  });
  if (!allowedDirectory(resolved) || !contained) throw new Error('File outside Hermes media directories.');
  const limit = mediaLimit(resolved);
  const info = await stat(resolved);
  if (!info.isFile() || info.size > limit) throw new Error('Media exceeds inline limit.');
  const bytes = await readFile(resolved);
  if (bytes.length > limit) throw new Error('Media exceeds inline limit.');
  return bytes;
}

const CACHE_TTL_MS = 60_000, CACHE_ENTRIES = 4, CACHE_BYTES = 256_000_000;
const cache = new Map<string, { at: number; bytes: Buffer }>();
const inflight = new Map<string, Promise<Buffer>>();
/** Newest last; expired, over-count and over-size entries go oldest first. */
function remember(ref: string, bytes: Buffer, at: number): void {
  cache.delete(ref); cache.set(ref, { at, bytes });
  let total = 0; for (const entry of cache.values()) total += entry.bytes.length;
  for (const [key, entry] of cache) {
    if (cache.size <= CACHE_ENTRIES && total <= CACHE_BYTES && at - entry.at < CACHE_TTL_MS) break;
    cache.delete(key); total -= entry.bytes.length;
  }
}

/** The same root and size checks run on the media host, from the current release tree. */
async function fetchRemoteMedia(file: string, host: string): Promise<Buffer> {
  // A fixed, base64-encoded program avoids interpolating paths into a remote shell.
  const script = `import('/opt/tiller-releases/current/server/src/hermesMedia.ts').then(m=>m.readHermesImage(${JSON.stringify(file)})).then(b=>process.stdout.write(b)).catch(()=>process.exit(1));`;
  const program = Buffer.from(script).toString('base64');
  const { stdout } = await promisify(execFile)('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host,
    `node --import /opt/tiller-releases/current/node_modules/tsx/dist/loader.mjs -e 'eval(Buffer.from("${program}","base64").toString())'`], { encoding: 'buffer', timeout: 25_000, maxBuffer: LIMIT + 65536 });
  if (stdout.length > mediaLimit(file)) throw new Error('Media exceeds inline limit.');
  return stdout;
}

const REF = new RegExp(`^\\/hermes-media\\/([A-Za-z0-9_-]+)\\.(?:${MEDIA_EXT})$`, 'i');
export async function readHermesMedia(ref: string, remote = fetchRemoteMedia, now = Date.now): Promise<Buffer> {
  const match = ref.match(REF);
  if (!match) throw new Error('Invalid Hermes image reference.');
  const file = Buffer.from(match[1], 'base64url').toString();
  if (hermesImagePath(file) !== ref) throw new Error('Invalid Hermes image reference.');
  const host = process.env.TILLER_HERMES_MEDIA_SSH;
  if (!host) return readHermesImage(file);
  if (!/^[a-zA-Z0-9_.@-]+$/.test(host) || host.startsWith('-')) throw new Error('Invalid media host.');
  // A <video> probe and its first seeks hit the same ref within seconds: one
  // ssh transfer serves them all instead of a 64 MB pull per Range request.
  const hit = cache.get(ref);
  if (hit) { if (now() - hit.at < CACHE_TTL_MS) return hit.bytes; cache.delete(ref); }
  let pending = inflight.get(ref);
  if (!pending) {
    pending = remote(file, host).then(bytes => { remember(ref, bytes, now()); return bytes; }).finally(() => inflight.delete(ref));
    inflight.set(ref, pending);
  }
  return pending;
}
