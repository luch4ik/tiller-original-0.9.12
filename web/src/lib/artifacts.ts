/**
 * Which host files a transcript can show inline, and how to reach them.
 *
 * `/api/fs/media` serves media only (images, video, audio, glTF) plus the
 * helm's own refs: `/hermes-media/…` (Hermes workspace files) and
 * `/tiller-inline/<hash>/<name>` (images that only ever existed as base64 —
 * pasted, generated, or a screenshot read before it was overwritten). A path
 * to any other kind of file is a link to copy, never a dead preview card.
 *
 * Laptop sessions bridged through another helm (`claude-laptop-…`,
 * `terminal-laptop-…`) name files on the laptop: those paths travel as
 * `/__tiller_laptop__/…`, which the bridging helm forwards. Structured item
 * fields arrive already prefixed; paths read out of prose are prefixed here.
 */
import { createContext } from 'react';
import { hermesMediaRef, hermesMediaUrlRefs, isHermesMediaRef, hermesMediaName } from './hermesMedia';
import { shortenPath } from './format';

export type ArtifactKind = 'image' | 'video' | 'audio' | 'model' | 'file';

export const INLINE_MEDIA_PREFIX = '/tiller-inline/';
const LAPTOP_PREFIX = '/__tiller_laptop__';

export const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif|apng|bmp|heic|heif|svg)$/i;
export const VIDEO_EXT = /\.(mp4|webm|mov|m4v)$/i;
export const AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i;
export const MODEL_EXT = /\.(glb|gltf)$/i;
const MEDIA_EXT = 'png|jpe?g|webp|gif|avif|apng|bmp|heic|heif|svg|mp4|webm|mov|m4v|mp3|m4a|aac|wav|flac|ogg|opus|glb|gltf';
const MEDIA_FILE = new RegExp(`\\.(?:${MEDIA_EXT})$`, 'i');

export function artifactKind(filePath: string): ArtifactKind {
  const clean = filePath.split(/[?#]/)[0];
  if (IMAGE_EXT.test(clean)) return 'image';
  if (VIDEO_EXT.test(clean)) return 'video';
  if (AUDIO_EXT.test(clean)) return 'audio';
  if (MODEL_EXT.test(clean)) return 'model';
  return 'file';
}

/** What the media route will actually serve. */
export function isMediaPath(filePath: string): boolean {
  return artifactKind(filePath) !== 'file';
}

/** Media, or a file in the helm's upload store (it serves any type it indexed: an attached PDF, a zip). */
export function isServablePath(filePath: string): boolean {
  return isMediaPath(filePath) || /\/uploads\/[^/]+$/.test(filePath);
}

export function isInlineMediaRef(value: string): boolean {
  return value.startsWith(INLINE_MEDIA_PREFIX) || value.startsWith(LAPTOP_PREFIX + INLINE_MEDIA_PREFIX);
}

/** Only same-host absolute files may cross the authenticated media endpoint. */
export function normalizeLocalPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let candidate = value.trim().replace(/^[`'"<]+|[`'">,;:.!?]+$/g, '');
  if (!candidate || candidate.length > 4096 || /[\0\r\n]/.test(candidate)) return null;
  if (candidate.startsWith('file://')) {
    try {
      const url = new URL(candidate);
      if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost')) return null;
      candidate = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  }
  return candidate.startsWith('/') && !candidate.startsWith('//') ? candidate : null;
}

export function isLaptopThread(threadId: string | null | undefined): boolean {
  return !!threadId && /^(?:claude|terminal)-laptop-/.test(threadId);
}

/** A host path as the media route of THIS helm names it (see the header). */
export function artifactMediaPath(filePath: string, threadId?: string | null): string {
  if (!isLaptopThread(threadId) || !filePath.startsWith('/') || filePath.startsWith('//')) return filePath;
  if (filePath.startsWith(LAPTOP_PREFIX + '/') || isHermesMediaRef(filePath)) return filePath;
  return LAPTOP_PREFIX + filePath;
}

export function mediaUrl(filePath: string, threadId?: string | null): string {
  return `/api/fs/media?path=${encodeURIComponent(artifactMediaPath(filePath, threadId))}`;
}

/** A preview's remote image or favicon, fetched by the helm (unfurl.ts proxiedImage). */
export function proxiedImageUrl(href: string): string {
  return `/api/unfurl/image?url=${encodeURIComponent(href)}`;
}

/** File name and location line for a path, readable for the helm's own refs too. */
export function artifactLabel(filePath: string, sourcePath?: string | null): { head: string; name: string } {
  if (isHermesMediaRef(filePath)) return { head: 'Hermes media', name: hermesMediaName(filePath) };
  if (isInlineMediaRef(filePath)) {
    const source = sourcePath ? shortenPath(sourcePath) : null;
    return { head: source ? source.head || 'from the conversation' : 'from the conversation', name: source?.name || shortenPath(filePath).name };
  }
  return shortenPath(filePath.startsWith(LAPTOP_PREFIX + '/') ? filePath.slice(LAPTOP_PREFIX.length) : filePath);
}

export function uniquePaths(values: Array<string | null | undefined>, cap = 6): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (value) seen.add(value);
    if (seen.size >= cap) break;
  }
  return [...seen];
}

const MEDIA_IN_TEXT = new RegExp(
  `(?:^|[\\s([{"'])(file:\\/\\/[^\\s<>"'\`)\\]]+|\\/[^\\s<>"'\`)\\]]+\\.(?:${MEDIA_EXT}))(?=$|[\\s)\\]}"'.,;:!?])`, 'gim');

/** Media files named in prose (links, code spans, bare paths, Hermes URLs) become previews. */
export function extractArtifactPathsFromText(text: string, cap = 6): string[] {
  const paths: Array<string | null> = [];
  const add = (raw: string) => {
    const path = hermesMediaRef(raw) ?? normalizeLocalPath(raw);
    if (path && (isHermesMediaRef(path) || MEDIA_FILE.test(path.split(/[?#]/)[0]) || isServablePath(path))) paths.push(path);
  };
  for (const match of text.matchAll(/\]\((file:\/\/[^)\n]+|\/[^)\n]+)\)/g)) add(match[1]);
  for (const match of text.matchAll(/`(file:\/\/[^`\n]+|\/[^`\n]+)`/g)) add(match[1]);
  // The sealed message already reads `[Video](/hermes-media/…)`; while it streams
  // the agent's own `https://hermes.example.invalid/files/clip.mp4` (or the lapsed hermes.legacy.example.invalid) maps to the same ref.
  paths.push(...hermesMediaUrlRefs(text));
  for (const match of text.matchAll(MEDIA_IN_TEXT)) add(match[1]);
  return uniquePaths(paths, cap);
}

/** Pull explicit path/URI fields from tool results without treating HTML as markup. */
export function extractStructuredArtifactPaths(root: unknown, cap = 6): string[] {
  const paths: Array<string | null> = [];
  const seen = new WeakSet<object>();
  let visited = 0;
  const walk = (value: unknown, key = '', depth = 0) => {
    if (paths.length >= cap || visited++ > 300 || depth > 6 || value == null) return;
    if (typeof value === 'string') {
      if (/^(path|savedPath|filePath|outputPath|outputFile|uri|url)$/i.test(key)) {
        const path = hermesMediaRef(value) ?? normalizeLocalPath(value);
        if (path && (isHermesMediaRef(path) || isServablePath(path))) paths.push(path);
      } else if (/^(text|output_hint|message)$/i.test(key)) {
        paths.push(...extractArtifactPathsFromText(value, cap));
      }
      return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((entry) => walk(entry, key, depth + 1));
      return;
    }
    Object.entries(value as Record<string, unknown>).forEach(([childKey, child]) => walk(child, childKey, depth + 1));
  };
  walk(root);
  return uniquePaths(paths, cap);
}

/**
 * Media a command says it made: "Saved screenshot to /tmp/shot.png",
 * "Output #0, mp4, to '/tmp/out.mp4'", "wrote → /x.webp". A listing (`ls`,
 * `find`) names files without saying it made them, so it shows nothing.
 */
const MADE = /\b(?:sav(?:e|ed|ing)|wr(?:ote|itten|iting)|creat(?:ed|ing)|export(?:ed|ing)|render(?:ed|ing)|generat(?:ed|ing)|captur(?:ed|ing)|screenshot|record(?:ed|ing)|download(?:ed|ing)|output|stored|encoded|converted)\b|→|->|=>/i;
export function commandOutputMedia(output: string, cap = 3): string[] {
  if (!output || !output.includes('/')) return [];
  const paths: string[] = [];
  const lines = output.length > 200_000 ? output.slice(-200_000).split('\n') : output.split('\n');
  for (const line of lines) {
    if (line.length > 2000 || !MADE.test(line)) continue;
    for (const path of extractArtifactPathsFromText(line, cap)) if (!paths.includes(path)) paths.push(path);
    if (paths.length >= cap) break;
  }
  return paths.slice(0, cap);
}

/** Paths a turn's `imageView` rows already show (and the files they came from): prose naming them again adds no second copy. */
export function turnMediaPaths(items: ReadonlyArray<{ type: string; [key: string]: unknown }>): string[] {
  const paths: string[] = [];
  for (const item of items) {
    if (item.type !== 'imageView') continue;
    for (const value of [item.path, item.sourcePath]) {
      const path = normalizeLocalPath(value);
      if (path && !paths.includes(path)) paths.push(path);
    }
  }
  return paths;
}
export const TurnMedia = createContext<ReadonlySet<string>>(new Set());

/** The thread a transcript shows, so prose paths on bridged laptop threads reach the laptop. */
export const ArtifactThread = createContext<string | null>(null);
/** The session's working directory, for relative paths in prose. */
export const ArtifactCwd = createContext<string | null>(null);
