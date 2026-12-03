/**
 * Links in agent and user text: `https://…`, `www.…`, bare domains
 * (`github.com/anthropics/x`) and local file paths (`/home/example/x.png`,
 * `~/notes.md`, `src/index.ts`, `file:///…`). Mirrored in the Compose
 * client (Linkify.kt); keep the two in step.
 *
 * Bare domains are the risky kind — `README.md`, `setup.py`, `main.rs` and
 * `Safari.app` all look like domains — so only a conservative TLD list
 * qualifies, and the ambiguous TLDs (`.io`, `.ai`, `.app`, `.dev`…) need a
 * path or a subdomain before they count.
 */

export type LinkMatch =
  | { kind: 'url'; start: number; end: number; text: string; href: string }
  | { kind: 'path'; start: number; end: number; text: string; path: string };

export type Segment =
  | { kind: 'text'; text: string }
  | { kind: 'url'; text: string; href: string }
  | { kind: 'path'; text: string; path: string };

const STRONG_TLDS = [
  'com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'info', 'biz', 'ru', 'su', 'ua', 'by', 'kz', 'uk', 'us', 'ca',
  'de', 'fr', 'es', 'it', 'nl', 'be', 'ch', 'at', 'se', 'no', 'fi', 'dk', 'pl', 'cz', 'il', 'jp', 'cn', 'kr', 'in',
  'br', 'au', 'nz', 'eu', 'online', 'site', 'xyz', 'club', 'top', 'store', 'shop', 'tech', 'cloud', 'news', 'blog',
  'wiki', 'page', 'link', 'live', 'pro', 'space', 'website', 'world', 'today', 'media', 'digital', 'studio', 'design',
  'рф',
];
/** Real TLDs that are also words or file extensions: they need a path or a subdomain. */
const AMBIGUOUS_TLDS = ['io', 'ai', 'app', 'dev', 'me', 'tv', 'co', 'gg', 'so', 'ly', 'to', 'fm', 'cc', 'sh', 'ws', 'im', 'is', 'am', 'vc', 'gl', 'gd'];
const STRONG = new Set(STRONG_TLDS);
const TLD_ALTERNATION = [...STRONG_TLDS, ...AMBIGUOUS_TLDS].sort((a, b) => b.length - a.length).join('|');

/** Known roots make an extension-less absolute path a path; anything else needs an extension. */
const ROOTS = 'home|tmp|root|mnt|opt|var|etc|usr|srv|data|media|Users|private|run|snap|nix|workspace|workspaces|code|Volumes';
const PATH_CHAR = "[^\\s<>\"'`()\\[\\]{},;|*]";
const EXT = '\\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}';

const RULES = [
  // 1. scheme URLs
  `(?<url>\\bhttps?:\\/\\/[^\\s<>"'\`\\u00a0]+)`,
  // 2. file:// URLs (a local file, not a page)
  `(?<file>\\bfile:\\/\\/\\/[^\\s<>"'\`]+)`,
  // 3. www. domains
  `(?<www>(?<![\\p{L}\\p{N}@.\\/-])www\\.[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)+(?::\\d{2,5})?(?:[/?#][^\\s<>"'\`]*)?)`,
  // 4. bare domains: labels + known TLD, a delimiter after it, then an optional path
  `(?<bare>(?<![\\p{L}\\p{N}_@.\\/:~-])(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?\\.)+(?:${TLD_ALTERNATION})(?![\\p{L}\\p{N}_-])(?::\\d{2,5})?(?:[/?#][^\\s<>"'\`]*)?)`,
  // 5. absolute and home paths
  `(?<abs>(?<![\\p{L}\\p{N}_:/.~-])(?:~|\\/(?:${ROOTS}))\\/${PATH_CHAR}*|(?<![\\p{L}\\p{N}_:/.~-])\\/${PATH_CHAR}+(?:\\/${PATH_CHAR}+)+?${EXT}(?![\\p{L}\\p{N}_/]))`,
  // 6. relative paths: a slash and an extension
  `(?<rel>(?<![\\p{L}\\p{N}_:/.~@-])(?:\\.{1,2}\\/)?[\\p{L}\\p{N}_@.+-]+(?:\\/[\\p{L}\\p{N}_@.+-]+)+${EXT}(?![\\p{L}\\p{N}_/]))`,
];
const LINKS = new RegExp(RULES.join('|'), 'giu');

/** Sentence punctuation and unbalanced closers are not part of a link. */
export function trimLink(raw: string): string {
  let text = raw;
  for (;;) {
    const last = text.at(-1) ?? '';
    if (/[.,;:!?…'"»”’*_]/.test(last)) { text = text.slice(0, -1); continue; }
    const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
    if (pairs[last]) {
      const open = text.split(pairs[last]).length - 1;
      const close = text.split(last).length - 1;
      if (close > open) { text = text.slice(0, -1); continue; }
    }
    return text;
  }
}

function hostOf(href: string): string | null {
  try { return new URL(href).hostname.toLowerCase(); } catch { return null; }
}

/** Hosts the helm never fetches and a phone cannot reach anyway. */
export function privateHost(host: string): boolean {
  const name = host.toLowerCase();
  if (name.startsWith('[')) {
    const v6 = name.slice(1, -1);
    return v6 === '::1' || v6.startsWith('::') || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)) {
    const [a, b] = name.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return !name.includes('.') || name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.internal') ||
    name.endsWith('.lan') || name.endsWith('.home.arpa');
}

function decodedFileUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'file:' && (!url.hostname || url.hostname === 'localhost') ? decodeURIComponent(url.pathname) : null;
  } catch {
    return null;
  }
}

/** Every link in plain text, in order, non-overlapping. */
export function findLinks(text: string, options: { paths?: boolean } = {}): LinkMatch[] {
  const paths = options.paths !== false;
  const out: LinkMatch[] = [];
  for (const match of text.matchAll(LINKS)) {
    const groups = match.groups ?? {};
    const raw = groups.url ?? groups.file ?? groups.www ?? groups.bare ?? groups.abs ?? groups.rel;
    if (!raw) continue;
    const trimmed = trimLink(raw);
    if (!trimmed) continue;
    const start = match.index ?? 0;
    const end = start + trimmed.length;
    if (groups.url) {
      if (/^https?:\/\/$/i.test(trimmed)) continue;
      out.push({ kind: 'url', start, end, text: trimmed, href: trimmed });
    } else if (groups.file) {
      const path = decodedFileUrl(trimmed);
      if (path && paths) out.push({ kind: 'path', start, end, text: trimmed, path });
    } else if (groups.www) {
      out.push({ kind: 'url', start, end, text: trimmed, href: 'https://' + trimmed });
    } else if (groups.bare) {
      const host = trimmed.split(/[/?#:]/)[0];
      const labels = host.split('.');
      const tld = labels.at(-1)!.toLowerCase();
      const hasPath = trimmed.length > host.length && /[/?#]./.test(trimmed.slice(host.length));
      if (!STRONG.has(tld) && !hasPath && labels.length < 3) continue;
      out.push({ kind: 'url', start, end, text: trimmed, href: 'https://' + trimmed });
    } else if (paths) {
      if (/^(?:~\/?|\/[^/]*\/?)$/.test(trimmed)) continue; // a bare root names no file
      out.push({ kind: 'path', start, end, text: trimmed, path: trimmed });
    }
  }
  return out;
}

/** Plain text as text/url/path segments, for renderers without a markdown pass. */
export function linkify(text: string, options: { paths?: boolean } = {}): Segment[] {
  const segments: Segment[] = [];
  let at = 0;
  for (const link of findLinks(text, options)) {
    if (link.start > at) segments.push({ kind: 'text', text: text.slice(at, link.start) });
    segments.push(link.kind === 'url' ? { kind: 'url', text: link.text, href: link.href } : { kind: 'path', text: link.text, path: link.path });
    at = link.end;
  }
  if (at < text.length) segments.push({ kind: 'text', text: text.slice(at) });
  return segments;
}

/** Fenced blocks and inline code are commands and examples, not links to preview. */
export function withoutCode(markdown: string): string {
  return markdown
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[`~]*[ \t]*(?=\n|$)|(?![\s\S]))/gm, ' ')
    .replace(/`[^`\n]+`/g, ' ');
}

/**
 * The http(s) links worth a preview card, in order: no duplicates, no code,
 * no private hosts, at most `cap`.
 */
export function previewUrls(markdown: string, cap = 3, skip: (href: string) => boolean = () => false): string[] {
  const seen: string[] = [];
  for (const link of findLinks(withoutCode(markdown), { paths: false })) {
    if (link.kind !== 'url') continue;
    let href = link.href;
    try { href = new URL(href).href; } catch { continue; }
    const host = hostOf(href);
    if (!host || privateHost(host) || skip(href) || seen.includes(href)) continue;
    seen.push(href);
    if (seen.length >= cap) break;
  }
  return seen;
}

/** `src/x.png` against the session's directory; `~/x` against the user's home. */
export function resolveLocalPath(path: string, cwd: string | null | undefined): string | null {
  if (path.startsWith('/')) return normalizeSegments(path);
  if (path.startsWith('~/')) {
    const home = cwd?.match(/^(\/home\/[^/]+|\/root|\/Users\/[^/]+)/)?.[1];
    return home ? normalizeSegments(home + path.slice(1)) : null;
  }
  if (!cwd || !cwd.startsWith('/')) return null;
  return normalizeSegments(cwd.replace(/\/+$/, '') + '/' + path);
}

function normalizeSegments(path: string): string | null {
  const out: string[] = [];
  for (const segment of path.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { if (!out.length) return null; out.pop(); continue; }
    out.push(segment);
  }
  return '/' + out.join('/');
}
