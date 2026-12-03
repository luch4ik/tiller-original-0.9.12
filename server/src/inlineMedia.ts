/**
 * Images that exist only as base64 — a screenshot an agent Read (its file
 * since overwritten or gone), an image pasted into Claude Code, a codex data
 * URL, an MCP image block, a Hermes multimodal tool result — become ordinary
 * media paths: `/tiller-inline/<key>/<name>.<ext>`. Clients render them like
 * any host file through the authenticated `/api/fs/media` route, so no
 * megabytes of base64 ride the event stream or a `thread/resume` reply.
 *
 * The key is a content hash, so a re-hydrated transcript names the same bytes
 * with the same path. Bytes live in a small in-memory LRU and are written
 * behind to `TILLER_STATE_DIR/inline-media` (owner-only, size-capped; memory
 * only without a state directory), so a helm restart does not break the
 * images a phone is still showing.
 *
 * Only real raster images are accepted: the claimed media type is checked
 * against the file's magic bytes, and SVG/HTML never qualify.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFile } from 'node:fs';
import path from 'node:path';
import { mediaContentType } from './mediaPolicy.js';

export const INLINE_MEDIA_PREFIX = '/tiller-inline/';

/** Extension → content type for everything the store will serve. */
const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  heic: 'image/heic',
};
const EXTENSION_OF: Record<string, string> = {
  'image/png': 'png',
  'image/apng': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heic',
};

/** One decoded image, at most. A 4K PNG screenshot is ~10 MB. */
export const INLINE_MEDIA_MAX_BYTES = 32 * 1024 * 1024;
/** Data URLs shorter than this stay where they are (icons, pixels). */
const MIN_EXTERNALIZE_CHARS = 1024;

const REF = /^\/tiller-inline\/([a-f0-9]{40})\/([A-Za-z0-9][A-Za-z0-9._-]{0,95})$/;

/** What the bytes actually are; null for anything that is not a raster image we serve. */
export function sniffImage(bytes: Buffer): string | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brand = bytes.toString('ascii', 8, 12);
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'heic';
  }
  return null;
}

/**
 * Pixel size from an image's header (PNG, JPEG, GIF, WebP, BMP), so a client
 * can reserve the picture's box before the bytes arrive. Null when unknown.
 */
export function imageSize(bytes: Buffer): { width: number; height: number } | null {
  const ok = (width: number, height: number) => width > 0 && height > 0 && width < 100_000 && height < 100_000 ? { width, height } : null;
  try {
    switch (sniffImage(bytes)) {
      case 'png': return bytes.toString('ascii', 12, 16) === 'IHDR' ? ok(bytes.readUInt32BE(16), bytes.readUInt32BE(20)) : null;
      case 'gif': return ok(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
      case 'bmp': return ok(bytes.readInt32LE(18), Math.abs(bytes.readInt32LE(22)));
      case 'webp': {
        const chunk = bytes.toString('ascii', 12, 16);
        if (chunk === 'VP8 ') return ok(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
        if (chunk === 'VP8L') {
          const bits = bytes.readUInt32LE(21);
          return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
        }
        if (chunk === 'VP8X') return ok(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
        return null;
      }
      case 'jpg': {
        let at = 2;
        while (at + 9 < bytes.length) {
          if (bytes[at] !== 0xff) { at++; continue; }
          const marker = bytes[at + 1];
          if (marker === 0xff) { at++; continue; }
          if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
          const length = bytes.readUInt16BE(at + 2);
          // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC).
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return ok(bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5));
          }
          at += 2 + length;
        }
        return null;
      }
      default: return null;
    }
  } catch {
    return null;
  }
}

/** The size of base64 image data, decoding only its head. */
export function base64ImageSize(base64: string): { width: number; height: number } | null {
  if (typeof base64 !== 'string' || base64.length < 32) return null;
  return imageSize(Buffer.from(base64.slice(0, 131_072).replace(/\s+/g, ''), 'base64'));
}

/** A display name that is safe in a URL path segment and ends in the real extension. */
export function inlineMediaName(name: string | null | undefined, extension: string): string {
  const base = path.posix.basename(String(name ?? '').replace(/\\/g, '/'));
  const stem = base.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').replace(/_+/g, '_');
  return `${(stem || 'image').slice(0, 80)}.${extension}`;
}

export function isInlineMediaPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(INLINE_MEDIA_PREFIX);
}

type Entry = { bytes: Buffer; type: string };

export type InlineMediaOptions = {
  /** Write-behind directory; null keeps the store in memory only. */
  dir?: string | null;
  memoryBytes?: number;
  diskBytes?: number;
};

export class InlineMediaStore {
  private readonly memory = new Map<string, Entry>();
  private memoryUsed = 0;
  /** File name → size, oldest first (loaded from mtimes once, then kept in write/read order). */
  private disk: Map<string, number> | null = null;
  /** Writes in flight: eviction leaves them alone, or the late write would orphan its file. */
  private readonly writing = new Set<string>();
  private diskUsed = 0;
  private dirReady = false;
  private readonly dir: string | null;
  private readonly memoryBytes: number;
  private readonly diskBytes: number;

  constructor(options: InlineMediaOptions = {}) {
    this.dir = options.dir === undefined ? defaultDir() : options.dir;
    this.memoryBytes = options.memoryBytes ?? 64 * 1024 * 1024;
    this.diskBytes = options.diskBytes ?? 768 * 1024 * 1024;
  }

  /**
   * The media path for base64 image bytes, or null when they are not a
   * supported image. `mediaType` is a hint; the bytes decide.
   */
  remember(base64: string, mediaType?: string | null, name?: string | null): string | null {
    if (typeof base64 !== 'string' || base64.length < 16) return null;
    const payload = /\s/.test(base64) ? base64.replace(/\s+/g, '') : base64;
    // Base64 is 4 characters per 3 bytes: refuse oversized input before decoding it.
    if (payload.length > Math.ceil(INLINE_MEDIA_MAX_BYTES / 3) * 4 + 4) return null;
    const key = createHash('sha256').update(payload).digest('hex').slice(0, 40);
    const known = this.memory.get(key);
    if (known) return INLINE_MEDIA_PREFIX + key + '/' + inlineMediaName(name, extensionOfType(known.type) ?? 'png');
    const hinted = mediaType ? EXTENSION_OF[mediaType.toLowerCase().split(';')[0].trim()] : undefined;
    const onDisk = this.diskExtension(key, hinted);
    if (onDisk) return INLINE_MEDIA_PREFIX + key + '/' + inlineMediaName(name, onDisk);
    const bytes = Buffer.from(payload, 'base64');
    if (!bytes.length || bytes.length > INLINE_MEDIA_MAX_BYTES) return null;
    const extension = sniffImage(bytes);
    if (!extension) return null;
    this.keep(key, { bytes, type: TYPES[extension] });
    this.persist(key, extension, bytes);
    return INLINE_MEDIA_PREFIX + key + '/' + inlineMediaName(name, extension);
  }

  /** A `data:image/…;base64,…` URL as a media path; null when it is not one. */
  rememberDataUrl(url: string, name?: string | null): string | null {
    const match = /^data:(image\/[a-z0-9.+-]+)(?:;[a-z0-9-]+=[^;,]*)*;base64,/i.exec(url);
    if (!match) return null;
    return this.remember(url.slice(match[0].length), match[1], name);
  }

  /** Bytes and content type for a media path; null when unknown or evicted. */
  read(ref: string): Entry | null {
    const match = REF.exec(ref);
    if (!match) return null;
    const key = match[1];
    const extension = match[2].slice(match[2].lastIndexOf('.') + 1).toLowerCase();
    const hit = this.memory.get(key);
    if (hit) {
      this.memory.delete(key);
      this.memory.set(key, hit); // touched → most recent
      return hit;
    }
    if (!this.dir || !TYPES[extension]) return null;
    const file = path.join(this.dir, `${key}.${extension}`);
    try {
      const bytes = readFileSync(file);
      if (sniffImage(bytes) !== extension) return null;
      const entry = { bytes, type: TYPES[extension] };
      this.keep(key, entry);
      const index = this.diskIndex();
      const name = `${key}.${extension}`;
      if (index.has(name)) { const size = index.get(name)!; index.delete(name); index.set(name, size); }
      try { const now = new Date(); utimesSync(file, now, now); } catch { /* eviction order across restarts only */ }
      return entry;
    } catch {
      return null;
    }
  }

  private keep(key: string, entry: Entry): void {
    if (entry.bytes.length > this.memoryBytes) return;
    this.memory.set(key, entry);
    this.memoryUsed += entry.bytes.length;
    for (const [oldest, value] of this.memory) {
      if (this.memoryUsed <= this.memoryBytes) break;
      if (oldest === key) continue;
      this.memory.delete(oldest);
      this.memoryUsed -= value.bytes.length;
    }
  }

  /** Known from the index, not a stat per image: hydrating a long transcript asks for hundreds. */
  private diskExtension(key: string, hinted: string | undefined): string | null {
    if (!this.dir) return null;
    const index = this.diskIndex();
    for (const extension of hinted ? [hinted, ...Object.keys(TYPES)] : Object.keys(TYPES)) {
      if (index.has(`${key}.${extension}`)) return extension;
    }
    return null;
  }

  private persist(key: string, extension: string, bytes: Buffer): void {
    const dir = this.dir;
    if (!dir) return;
    try {
      if (!this.dirReady) { mkdirSync(dir, { recursive: true, mode: 0o700 }); this.dirReady = true; }
    } catch { return; }
    const index = this.diskIndex();
    const name = `${key}.${extension}`;
    if (index.has(name)) return;
    // Reserved before the write lands, so a burst of new images is evicted in the order it arrived.
    index.set(name, bytes.length);
    this.diskUsed += bytes.length;
    this.writing.add(name);
    writeFile(path.join(dir, name), bytes, { mode: 0o600, flag: 'wx' }, (err) => {
      this.writing.delete(name);
      if (err && (err as NodeJS.ErrnoException).code !== 'EEXIST' && index.get(name) === bytes.length) {
        index.delete(name); // the disk said no: the memory copy still serves
        this.diskUsed -= bytes.length;
        return;
      }
      if (this.diskUsed > this.diskBytes) this.evictDisk();
    });
  }

  /** Oldest first, from file mtimes, the first time the store touches its directory. */
  private diskIndex(): Map<string, number> {
    if (this.disk) return this.disk;
    const rows: { name: string; size: number; at: number }[] = [];
    if (this.dir) {
      try {
        for (const name of readdirSync(this.dir)) {
          if (!/^[a-f0-9]{40}\.[a-z]+$/.test(name)) continue;
          try { const info = statSync(path.join(this.dir, name)); rows.push({ name, size: info.size, at: info.mtimeMs }); } catch { /* raced */ }
        }
      } catch { /* no directory yet */ }
    }
    rows.sort((a, b) => a.at - b.at);
    this.disk = new Map(rows.map((row) => [row.name, row.size]));
    this.diskUsed = rows.reduce((sum, row) => sum + row.size, 0);
    return this.disk;
  }

  /** Oldest first, down to 80% of the cap. */
  private evictDisk(): void {
    if (!this.dir) return;
    const index = this.diskIndex();
    for (const [name, size] of index) {
      if (this.diskUsed <= this.diskBytes * 0.8) break;
      if (this.writing.has(name)) continue;
      index.delete(name);
      this.diskUsed -= size;
      try { unlinkSync(path.join(this.dir, name)); } catch { /* already gone */ }
    }
  }
}

/** Write-behind only where the helm keeps its state (production sets it); otherwise memory. */
function defaultDir(): string | null {
  const explicit = process.env.TILLER_INLINE_MEDIA_DIR;
  if (explicit !== undefined) return explicit ? path.resolve(explicit) : null;
  return process.env.TILLER_STATE_DIR ? path.resolve(process.env.TILLER_STATE_DIR, 'inline-media') : null;
}

function extensionOfType(type: string): string | null {
  return Object.entries(TYPES).find(([, value]) => value === type)?.[0] ?? null;
}

let shared: InlineMediaStore | null = null;
/** The helm's store. Tests may swap it for one with its own directory. */
export function inlineMediaStore(replacement?: InlineMediaStore): InlineMediaStore {
  if (replacement) shared = replacement;
  return (shared ??= new InlineMediaStore());
}

export function rememberInlineImage(base64: string, mediaType?: string | null, name?: string | null): string | null {
  return inlineMediaStore().remember(base64, mediaType, name);
}

export function readInlineMedia(ref: string): Entry | null {
  return inlineMediaStore().read(ref);
}

// ------------------------------------------------------------- path or bytes

/**
 * Whether a file still holds what the agent saw at `at`: present, an image, and
 * not rewritten since (a capture loop overwrites `latest.png` every pass, and
 * /tmp empties on reboot). Unknown `at` trusts the file.
 */
export function unchangedImageFile(file: unknown, at: number | null | undefined, slackMs = 2000): file is string {
  // Only what the media route would serve as an image (mediaPolicy.ts).
  if (typeof file !== 'string' || !path.isAbsolute(file) || !mediaContentType(file)?.startsWith('image/') || /[\0\r\n]/.test(file)) return false;
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size === 0 || info.size > 64 * 1024 * 1024) return false;
    return at == null || !Number.isFinite(at) || info.mtimeMs <= at + slackMs;
  } catch {
    return false;
  }
}

/** `file:///a%20b.png` → `/a b.png`; anything else unchanged. */
export function localPathFromUri(value: string): string {
  if (!value.startsWith('file://')) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost')) return value;
    return decodeURIComponent(url.pathname);
  } catch {
    return value;
  }
}

// ---------------------------------------------------------- protocol walker

const DATA_URL_IN_TEXT = /data:(image\/[a-z0-9.+-]+)(?:;[a-z0-9-]+=[^;,"'\s]*)*;base64,([A-Za-z0-9+/_-]+={0,2})/gi;
const BASE64_IMAGE = /^(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR|Qk[0-9A-Za-z])[A-Za-z0-9+/]+={0,2}$/;

/** Data URLs inside prose or JSON text become media paths; a cut-off one keeps only its label. */
export function externalizeDataUrls(text: string, store = inlineMediaStore()): { text: string; paths: string[] } {
  if (!text.includes('data:image/')) return { text, paths: [] };
  const paths: string[] = [];
  const out = text.replace(DATA_URL_IN_TEXT, (whole, type: string, payload: string, offset: number) => {
    if (whole.length < MIN_EXTERNALIZE_CHARS) return whole;
    const next = text[offset + whole.length];
    // A preview cut mid-base64 cannot be decoded into the image the model saw:
    // only a URL that is the whole string, or that a delimiter closes, counts.
    // Whitespace closes one only when the base64 is whole quads.
    const complete = (offset === 0 && next === undefined) ||
      (next !== undefined && (/["'`)\]}<>,]/.test(next) || (/\s/.test(next) && payload.length % 4 === 0)));
    const ref = complete ? store.remember(payload, type, 'image') : null;
    if (!ref) return `data:${type};base64,[omitted]`;
    if (!paths.includes(ref)) paths.push(ref);
    return ref;
  });
  return { text: out, paths };
}

/**
 * Copy-on-write pass over an engine payload: every inline image becomes a
 * media path, and everything else is returned as the same object.
 *
 * - `{type:'image', source:{type:'base64', data, media_type}}` (Anthropic) and
 *   `{type:'image', data, mimeType}` (MCP) → `{type:'image', mimeType, path}`
 * - `{type:'image', url:'data:…'}` (codex user input) → `{type:'localImage', path}`
 * - `{type:'input_image', image_url:'data:…'}` (codex rollout) → `{type:'image', path}`
 * - `image_url: {url:'data:…'}` → the same object with `url` set to the path
 * - an `imageGeneration` item's base64 `result` → `savedPath` (when it had none)
 * - data URLs in any other string, including JSON text → the path
 */
export function externalizeInlineMedia<T>(value: T, store = inlineMediaStore()): T {
  // A resumed five-figure codex thread is a few million nodes; walking it costs
  // about what serializing it does. The budget only stops a pathological payload.
  let budget = 5_000_000;
  const walk = (node: unknown, depth: number): unknown => {
    if (--budget < 0 || depth > 48) return node;
    if (typeof node === 'string') {
      return node.length >= MIN_EXTERNALIZE_CHARS && node.includes('data:image/') ? externalizeDataUrls(node, store).text : node;
    }
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      let copy: unknown[] | null = null;
      for (let i = 0; i < node.length; i++) {
        const next = walk(node[i], depth + 1);
        if (next !== node[i]) (copy ??= node.slice())[i] = next;
      }
      return copy ?? node;
    }
    const object = node as Record<string, any>;
    const replaced = imageBlock(object, store);
    if (replaced) return replaced;
    let copy: Record<string, unknown> | null = null;
    for (const key of Object.keys(object)) {
      const child = object[key];
      const next = walk(child, depth + 1);
      if (next !== child) (copy ??= { ...object })[key] = next;
    }
    return copy ?? object;
  };
  return walk(value, 0) as T;
}

function imageBlock(object: Record<string, any>, store: InlineMediaStore): Record<string, unknown> | null {
  const type = object.type;
  // Codex names some files as URLs (`file:///…` in imageView): clients expect a host path.
  if ((type === 'imageView' || type === 'localImage') && typeof object.path === 'string' && object.path.startsWith('file://')) {
    const local = localPathFromUri(object.path);
    return local === object.path ? null : { ...object, path: local };
  }
  if (type === 'image') {
    const source = object.source;
    if (source && typeof source === 'object' && source.type === 'base64' && typeof source.data === 'string') {
      const ref = store.remember(source.data, source.media_type, object.name);
      if (!ref) return { type: 'image', mimeType: source.media_type ?? null, omitted: true };
      const { source: _source, ...rest } = object;
      return { ...rest, type: 'image', mimeType: source.media_type ?? TYPES[ref.slice(ref.lastIndexOf('.') + 1)] ?? null, path: ref };
    }
    if (typeof object.data === 'string' && object.data.length >= MIN_EXTERNALIZE_CHARS && !object.path) {
      const ref = store.remember(object.data, object.mimeType ?? object.mime_type ?? object.media_type, object.name);
      const { data: _data, ...rest } = object;
      return ref ? { ...rest, path: ref } : { ...rest, omitted: true };
    }
    if (typeof object.url === 'string' && object.url.startsWith('data:image/') && object.url.length >= MIN_EXTERNALIZE_CHARS) {
      const ref = store.rememberDataUrl(object.url, object.name);
      if (!ref) return { ...object, url: 'data:image/png;base64,[omitted]' };
      const { url: _url, ...rest } = object;
      return { ...rest, type: 'localImage', path: ref };
    }
    return null;
  }
  if (type === 'input_image' && typeof object.image_url === 'string' && object.image_url.startsWith('data:image/')) {
    const ref = store.rememberDataUrl(object.image_url, object.name);
    return ref ? { type: 'image', path: ref } : { type: 'image', omitted: true };
  }
  if (type === 'imageGeneration' && typeof object.result === 'string' && object.result.length >= MIN_EXTERNALIZE_CHARS) {
    const data = object.result.startsWith('data:image/') ? object.result.replace(/^data:[^,]*,/, '') : object.result;
    if (!BASE64_IMAGE.test(data.slice(0, 4096)) && !object.result.startsWith('data:image/')) return null;
    const ref = store.remember(data, 'image/png', 'generated');
    return { ...object, result: '', ...(object.savedPath ? {} : ref ? { savedPath: ref } : {}) };
  }
  return null;
}
