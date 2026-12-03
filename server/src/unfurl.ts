import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

/**
 * Agent-produced links are untrusted input. Keep the server-side fetcher away
 * from loopback, link-local, RFC1918, carrier-grade NAT, and IPv6 ULA ranges,
 * including redirects and hostnames that resolve into them.
 */
export function privateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const octets = address.split('.').map(Number);
    const n = (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
    return (
      octets[0] === 0 ||
      octets[0] === 10 ||
      octets[0] === 127 ||
      (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168) ||
      (n >= 0xc6120000 && n <= 0xc613ffff) || // 198.18.0.0/15
      octets[0] >= 224
    );
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    // Anything starting with `::` is the all-zero-prefix space: unspecified,
    // loopback, IPv4-compatible, and IPv4-mapped. No global unicast address
    // lives there, so refuse the lot.
    //
    // Matching the dotted mapped form (`::ffff:127.0.0.1`) is not enough on its
    // own: the WHATWG URL parser rewrites it to hex, so `http://[::ffff:127.0.0.1]/`
    // arrives here as `::ffff:7f00:1` and slips past any dotted-form test.
    if (normalized.startsWith('::')) return true;
    return normalized.startsWith('fc') || normalized.startsWith('fd') ||
      normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
      normalized.startsWith('fea') || normalized.startsWith('feb');
  }
  return true;
}

export async function assertPublicFetchUrl(
  url: URL,
  resolve: (host: string) => Promise<{ address: string }[]> = host => lookup(host, { all: true, verbatim: true }),
): Promise<void> {
  await resolvePublicAddresses(url, resolve);
}

/** Same checks as `assertPublicFetchUrl`, but hands back the vetted addresses so
 * the caller can connect to exactly those (see `fetchPinned`). */
export async function resolvePublicAddresses(
  url: URL,
  resolve: (host: string) => Promise<{ address: string }[]> = host => lookup(host, { all: true, verbatim: true }),
): Promise<{ address: string }[]> {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Only public http(s) URLs are allowed.');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Private hosts are not allowed.');
  }
  // Only literal addresses can be judged before resolution. `privateAddress`
  // answers "true" for anything that is not an IP — the safe default for a
  // resolved-address check, but applied to a *hostname* it rejected every real
  // URL, so the unfurler fell into its catch and every link preview came back
  // empty. Names are judged below, on what they actually resolve to.
  if (isIP(host) && privateAddress(host)) throw new Error('Private hosts are not allowed.');
  if (isIP(host)) return [{ address: host }];
  const addresses = await resolve(host);
  if (!addresses.length || addresses.some((entry) => privateAddress(entry.address))) {
    throw new Error('URL resolves to a private host.');
  }
  return addresses;
}


export type PinnedResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: () => Promise<string>;
  bytes: () => Promise<Buffer>;
};

export type PinnedOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  /** Stop reading once this ASCII marker has arrived (`</head`): the rest of a page is not metadata. */
  stopAt?: string;
  /** Decide from status + headers whether the body is worth reading at all. */
  accept?: (status: number, headers: Record<string, string | string[] | undefined>) => boolean;
};

/**
 * GET with the DNS answer pinned: the socket connects to one of `addresses`
 * (already vetted by `resolvePublicAddresses`) while TLS still validates the
 * hostname. `fetch` would resolve the name a second time, and a rebinding
 * host answers that lookup with a private address. Never follows redirects;
 * the body is capped at `maxBytes`.
 */
export function fetchPinned(url: URL, addresses: { address: string }[], options: PinnedOptions = {}): Promise<PinnedResponse> {
  const rows = addresses.map((entry) => ({ address: entry.address, family: isIP(entry.address) }));
  if (!rows.length || rows.some((row) => !row.family)) return Promise.reject(new Error('No usable address.'));
  const lookupPinned = (_host: string, opts: any, callback: any) => {
    if (typeof opts === 'function') { opts(null, rows[0].address, rows[0].family); return; }
    if (opts?.all) callback(null, rows);
    else callback(null, rows[0].address, rows[0].family);
  };
  const maxBytes = options.maxBytes ?? 250_000;
  const timeoutMs = options.timeoutMs ?? 8000;
  const marker = options.stopAt ? Buffer.from(options.stopAt.toLowerCase(), 'latin1') : null;
  return new Promise((resolve, reject) => {
    // `timeout` below is socket-idle only; a slow-drip host must still end.
    let deadline: NodeJS.Timeout | undefined;
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'GET',
      headers: options.headers,
      lookup: lookupPinned as any,
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      let tail: Buffer = Buffer.alloc(0);
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        const body = Buffer.concat(chunks);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          bytes: async () => body,
          text: async () => body.toString('utf8'),
        });
      };
      if (options.accept && !options.accept(res.statusCode ?? 0, res.headers)) { finish(); res.destroy(); return; }
      res.on('data', (chunk: Buffer) => {
        if (done || size >= maxBytes) return;
        size += chunk.length;
        chunks.push(size > maxBytes ? chunk.subarray(0, chunk.length - (size - maxBytes)) : chunk);
        if (marker) {
          // Case-folded search across the chunk boundary, ASCII only.
          const window = Buffer.concat([tail, chunk]).toString('latin1').toLowerCase();
          if (window.includes(marker.toString('latin1'))) { finish(); res.destroy(); return; }
          tail = chunk.subarray(Math.max(0, chunk.length - marker.length));
        }
        if (size >= maxBytes) { finish(); res.destroy(); }
      });
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', () => finish());
    });
    deadline = setTimeout(() => req.destroy(new Error('Timed out.')), timeoutMs * 2);
    req.on('timeout', () => req.destroy(new Error('Timed out.')));
    req.on('error', (err) => { clearTimeout(deadline); reject(err); });
    req.on('close', () => clearTimeout(deadline));
    req.end();
  });
}

// ------------------------------------------------------------- public GET

export type PublicResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; url: URL };
/** One SSRF-vetted GET that follows redirects; injectable for tests. */
export type PublicGet = (url: URL, options: PinnedOptions & { maxRedirects?: number }) => Promise<PublicResponse>;

/**
 * Agent-produced links name sites that answer bots differently: many serve
 * their OpenGraph tags only to known link expanders (Reddit's page is a JS
 * challenge otherwise), so the unfurler says what it is in the expanders' terms.
 */
export const UNFURL_USER_AGENT = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com) TillerUnfurl/1.1';

export const publicGet: PublicGet = async (url, options) => {
  let target = url;
  const hops = options.maxRedirects ?? 4;
  for (let hop = 0; ; hop++) {
    // Resolve once and connect to exactly those addresses: a second lookup
    // inside fetch is the one a DNS-rebinding host answers differently.
    const addresses = await resolvePublicAddresses(target);
    const accept = options.accept;
    const page = await fetchPinned(target, addresses, {
      ...options,
      // A redirect's body is never read; the next hop is.
      accept: (status, headers) => !REDIRECT.has(status) && (!accept || accept(status, headers)),
    });
    if (!REDIRECT.has(page.status)) return { status: page.status, headers: page.headers, body: await page.bytes(), url: target };
    const location = page.headers.location;
    if (typeof location !== 'string' || !location || hop >= hops) throw new Error('Too many redirects.');
    target = new URL(location, target);
  }
};
const REDIRECT = new Set([301, 302, 303, 307, 308]);

function header(headers: PublicResponse['headers'], name: string): string {
  const value = headers[name];
  return (Array.isArray(value) ? value[0] : value ?? '').toString();
}

/** Servers that compress without being asked (we never send Accept-Encoding) still get read. */
function decoded(response: PublicResponse, limit: number): Buffer {
  const encoding = header(response.headers, 'content-encoding').toLowerCase().trim();
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return gunzipSync(response.body, { maxOutputLength: limit });
    if (encoding === 'br') return brotliDecompressSync(response.body, { maxOutputLength: limit });
    if (encoding === 'deflate') return inflateSync(response.body, { maxOutputLength: limit });
  } catch {
    return Buffer.alloc(0); // a truncated compressed head is unreadable; treat as no metadata
  }
  return response.body;
}

/** The page's own charset (header, then `<meta charset>`), so a windows-1251 page reads as Cyrillic. */
export function decodeHtml(body: Buffer, contentType = ''): string {
  const declared = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1]
    ?? /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(body.subarray(0, 8192).toString('latin1'))?.[1]
    ?? 'utf-8';
  try {
    return new TextDecoder(declared.toLowerCase(), { fatal: false }).decode(body);
  } catch {
    return body.toString('utf8');
  }
}

// ------------------------------------------------------------- the parser

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„',
  copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', deg: '°', euro: '€', pound: '£', yen: '¥',
  times: '×', divide: '÷', minus: '−', laquo2: '«', shy: '', zwj: '', zwnj: '', thinsp: ' ', ensp: ' ', emsp: ' ',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,8});/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return NAMED[body.toLowerCase()] ?? whole;
  });
}

/** Attributes of one tag, names lower-cased; quoted, single-quoted and bare values. */
export function tagAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const body = tag.replace(/^<[a-z]+/i, '').replace(/\/?>$/, '');
  for (const match of body.matchAll(/([^\s"'<>\/=]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!(name in attributes)) attributes[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attributes;
}

const clean = (value: string | null | undefined, cap: number): string | null => {
  if (!value) return null;
  const text = decodeEntities(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > cap ? text.slice(0, cap - 1).trimEnd() + '…' : text;
};

function absoluteHttp(value: string | null | undefined, base: URL): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim(), base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

export type PageMeta = {
  title: string | null;
  description: string | null;
  siteName: string | null;
  image: string | null;
  favicon: string | null;
  author: string | null;
};

/** OpenGraph, Twitter-card and plain HTML metadata from a page's head. */
export function parseUnfurlHtml(html: string, base: URL): PageMeta {
  const head = html.slice(0, 2_000_000);
  const meta = new Map<string, string>();
  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = tagAttributes(match[0]);
    const key = (attributes.property ?? attributes.name ?? attributes.itemprop ?? '').toLowerCase().trim();
    const content = attributes.content;
    if (key && content !== undefined && content.trim() && !meta.has(key)) meta.set(key, content);
  }
  const pick = (...keys: string[]) => keys.map((key) => meta.get(key)).find((value) => value?.trim()) ?? null;
  const titleTag = /<title\b[^>]*>([\s\S]{0,600}?)<\/title>/i.exec(head)?.[1] ?? null;

  let favicon: { href: string; score: number } | null = null;
  let imageSrc: string | null = null;
  for (const match of head.matchAll(/<link\b[^>]*>/gi)) {
    const attributes = tagAttributes(match[0]);
    const rel = (attributes.rel ?? '').toLowerCase().split(/\s+/);
    const href = absoluteHttp(attributes.href, base);
    if (!href) continue;
    if (rel.includes('image_src')) imageSrc ??= href;
    if (!rel.includes('icon') && !rel.includes('apple-touch-icon') && !rel.includes('apple-touch-icon-precomposed')) continue;
    // Prefer a crisp raster icon around 64-192 px; an .ico or an SVG only when that is all there is.
    const size = Math.max(0, ...String(attributes.sizes ?? '').split(/\s+/).map((entry) => Number(entry.split('x')[0]) || 0));
    const type = (attributes.type ?? '').toLowerCase();
    const svg = type.includes('svg') || /\.svg(?:$|\?)/i.test(href);
    const ico = type.includes('icon') || /\.ico(?:$|\?)/i.test(href);
    const score = (rel.some((r) => r.startsWith('apple-touch-icon')) ? 180 : size || 32) - (size > 256 ? 200 : 0) - (svg ? 40 : 0) - (ico ? 20 : 0);
    if (!favicon || score > favicon.score) favicon = { href, score };
  }

  return {
    title: clean(pick('og:title', 'twitter:title') ?? titleTag ?? pick('title'), 300),
    description: clean(pick('og:description', 'twitter:description', 'description'), 400),
    siteName: clean(pick('og:site_name', 'application-name', 'apple-mobile-web-app-title'), 80),
    image: absoluteHttp(pick('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src') ?? imageSrc, base),
    favicon: favicon?.href ?? absoluteHttp('/favicon.ico', base),
    author: clean(pick('author', 'article:author', 'twitter:creator'), 80),
  };
}

// ------------------------------------------------------------- providers

/** The video id for any YouTube URL shape; null when it is not a video. */
export function youtubeId(url: URL): string | null {
  const host = url.hostname.replace(/^(?:www\.|m\.|music\.)/, '');
  if (host === 'youtu.be') return /^\/([\w-]{6,20})/.exec(url.pathname)?.[1] ?? null;
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  if (url.pathname === '/watch') return url.searchParams.get('v')?.match(/^[\w-]{6,20}$/)?.[0] ?? null;
  return /^\/(?:shorts|live|embed|v)\/([\w-]{6,20})/.exec(url.pathname)?.[1] ?? null;
}

type Provider = { name: string; matches: (url: URL) => boolean; endpoint: (url: URL) => string };
const enc = encodeURIComponent;
const hostIs = (url: URL, ...hosts: string[]) => hosts.includes(url.hostname.replace(/^(?:www\.|m\.|mobile\.)/, ''));
/** Sites whose pages say little to a bot but whose oEmbed says exactly what the link is. */
export const OEMBED_PROVIDERS: Provider[] = [
  { name: 'YouTube', matches: (url) => youtubeId(url) !== null,
    endpoint: (url) => `https://www.youtube.com/oembed?format=json&url=${enc(`https://www.youtube.com/watch?v=${youtubeId(url)}`)}` },
  { name: 'X', matches: (url) => hostIs(url, 'x.com', 'twitter.com') && /^\/[^/]+\/status(?:es)?\/\d+/.test(url.pathname),
    endpoint: (url) => `https://publish.twitter.com/oembed?omit_script=1&dnt=true&url=${enc(url.href)}` },
  { name: 'Vimeo', matches: (url) => hostIs(url, 'vimeo.com') && /^\/\d+/.test(url.pathname),
    endpoint: (url) => `https://vimeo.com/api/oembed.json?url=${enc(url.href)}` },
  { name: 'Spotify', matches: (url) => url.hostname === 'open.spotify.com',
    endpoint: (url) => `https://open.spotify.com/oembed?url=${enc(url.href)}` },
  { name: 'SoundCloud', matches: (url) => hostIs(url, 'soundcloud.com') && url.pathname.split('/').filter(Boolean).length >= 2,
    endpoint: (url) => `https://soundcloud.com/oembed?format=json&url=${enc(url.href)}` },
  { name: 'TikTok', matches: (url) => hostIs(url, 'tiktok.com') && /\/video\/\d+/.test(url.pathname),
    endpoint: (url) => `https://www.tiktok.com/oembed?url=${enc(url.href)}` },
];

/** An oEmbed reply as page metadata; X's reply is the post's own markup. */
export function oembedMeta(provider: string, data: any): PageMeta | null {
  if (!data || typeof data !== 'object') return null;
  const thumbnail = typeof data.thumbnail_url === 'string' && /^https?:\/\//.test(data.thumbnail_url) ? data.thumbnail_url : null;
  const author = clean(typeof data.author_name === 'string' ? data.author_name : null, 80);
  if (provider === 'X') {
    const html = typeof data.html === 'string' ? data.html : '';
    const post = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html)?.[1] ?? '';
    const text = clean(post.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''), 400);
    if (!author && !text) return null;
    return { title: author ? `${author} on X` : 'Post on X', description: text, siteName: 'X', image: thumbnail, favicon: 'https://abs.twimg.com/favicons/twitter.3.ico', author };
  }
  const title = clean(typeof data.title === 'string' ? data.title : null, 300);
  if (!title) return null;
  return { title, description: null, siteName: clean(data.provider_name, 80) ?? provider, image: thumbnail, favicon: null, author };
}

// ------------------------------------------------------------- unfurl

export type Unfurl = {
  url: string;
  host: string;
  kind: 'page' | 'image' | 'video' | 'audio' | 'file';
  title: string | null;
  description: string | null;
  siteName: string | null;
  image: string | null;
  favicon: string | null;
  author: string | null;
};

const PAGE_HEADERS = {
  'user-agent': UNFURL_USER_AGENT,
  accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
  'accept-language': 'en-US,en;q=0.8,ru;q=0.6',
};
/** YouTube's head runs past 780 KB; nothing else we have seen comes close. */
const PAGE_BYTES = 1_500_000;

export function emptyUnfurl(url: URL): Unfurl {
  return { url: url.href, host: displayHost(url), kind: 'page', title: null, description: null, siteName: null, image: null, favicon: null, author: null };
}

export function displayHost(url: URL): string {
  return url.host.replace(/^www\./, '');
}

function fileTitle(url: URL): string | null {
  const name = url.pathname.split('/').filter(Boolean).pop();
  if (!name) return null;
  try { return clean(decodeURIComponent(name), 120); } catch { return clean(name, 120); }
}

/**
 * What a link is: oEmbed for the providers that have it, else the page's own
 * head, else (for media files) the file itself. Never throws; a link the
 * helm cannot read comes back with nulls and the client keeps it a plain link.
 */
export async function unfurlUrl(url: URL, get: PublicGet = publicGet, budgetMs = 15_000): Promise<Unfurl> {
  const result = emptyUnfurl(url);
  // Each hop has its own timeouts; the whole answer still has one deadline.
  const deadline = Date.now() + budgetMs;
  const timed: PublicGet = (target, options) => {
    const left = deadline - Date.now();
    if (left <= 0) return Promise.reject(new Error('Out of time.'));
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      get(target, { ...options, timeoutMs: Math.min(options.timeoutMs ?? 8000, left) }),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Out of time.')), left); }),
    ]).finally(() => clearTimeout(timer));
  };
  return unfurlWithin(url, result, timed);
}

async function unfurlWithin(url: URL, result: Unfurl, get: PublicGet): Promise<Unfurl> {
  const provider = OEMBED_PROVIDERS.find((entry) => entry.matches(url));
  if (provider) {
    try {
      const reply = await get(new URL(provider.endpoint(url)), {
        timeoutMs: 6000, maxBytes: 200_000, headers: { 'user-agent': UNFURL_USER_AGENT, accept: 'application/json' },
      });
      if (reply.status >= 200 && reply.status < 300) {
        const meta = oembedMeta(provider.name, JSON.parse(decodeHtml(decoded(reply, 1_000_000))));
        if (meta) Object.assign(result, meta);
      }
    } catch { /* fall through to the page */ }
  }
  const youtube = youtubeId(url);
  if (!result.title) {
    try {
      const page = await get(url, {
        timeoutMs: 8000, maxBytes: PAGE_BYTES, headers: PAGE_HEADERS, stopAt: '</head',
        accept: (_status, headers) => {
          const type = header(headers, 'content-type').toLowerCase();
          return !type || type.includes('html') || type.includes('xml');
        },
      });
      const type = header(page.headers, 'content-type').toLowerCase();
      result.host = displayHost(page.url);
      // A refusal (habr answers this laptop's VPN exit with a 403 octet-stream) describes nothing.
      if (page.status < 200 || page.status >= 400) {
        // keep the empty card
      } else if (/^(image|video|audio)\//.test(type)) {
        result.kind = type.slice(0, type.indexOf('/')) as Unfurl['kind'];
        result.title = fileTitle(page.url);
        if (result.kind === 'image') result.image = page.url.href;
      } else if (type && !type.includes('html') && !type.includes('xml')) {
        result.kind = 'file';
        result.title = fileTitle(page.url);
      } else {
        const meta = parseUnfurlHtml(decodeHtml(decoded({ ...page }, PAGE_BYTES * 4), type), page.url);
        for (const [key, value] of Object.entries(meta) as [keyof PageMeta, string | null][]) {
          if (value && !result[key]) result[key] = value;
        }
      }
    } catch { /* unreachable or refused: what we have is the answer */ }
  }
  if (youtube) {
    result.image ??= `https://i.ytimg.com/vi/${youtube}/hqdefault.jpg`;
    result.siteName ??= 'YouTube';
    result.kind = 'video';
  }
  if (provider?.name === 'X') result.siteName ??= 'X';
  if (result.favicon === null && (result.title || result.image)) result.favicon = absoluteHttp('/favicon.ico', new URL(url.origin));
  return result;
}

// ------------------------------------------------------------- caching

type CacheEntry<T> = { at: number; ttl: number; value: T };
class Lru<T> {
  private readonly map = new Map<string, CacheEntry<T>>();
  constructor(private readonly cap: number, private readonly cost: (value: T) => number = () => 1) {}
  private used = 0;
  get(key: string, now: number): T | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    if (now - entry.at > entry.ttl) { this.used -= this.cost(entry.value); return undefined; }
    this.map.set(key, entry);
    return entry.value;
  }
  set(key: string, value: T, ttl: number, now: number): void {
    const previous = this.map.get(key);
    if (previous) { this.map.delete(key); this.used -= this.cost(previous.value); }
    this.map.set(key, { at: now, ttl, value });
    this.used += this.cost(value);
    for (const [oldest, entry] of this.map) {
      if (this.used <= this.cap) break;
      this.map.delete(oldest);
      this.used -= this.cost(entry.value);
    }
  }
}

/** A few fetches at a time; past a short queue, a link simply stays a link. */
class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly limit: number, private readonly queue: number) {}
  async run<T>(work: () => Promise<T>, overflow: () => T): Promise<T> {
    if (this.active >= this.limit) {
      if (this.waiting.length >= this.queue) return overflow();
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try { return await work(); } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

const UNFURL_OK_MS = 6 * 60 * 60_000;
const UNFURL_MISS_MS = 10 * 60_000;
const unfurls = new Lru<Unfurl>(1000);
const unfurlsInFlight = new Map<string, Promise<Unfurl>>();
const gate = new Gate(6, 64);

/** `unfurlUrl` behind a cache (hours for a hit, minutes for a miss), one fetch per URL at a time. */
export function unfurlCached(url: URL, get: PublicGet = publicGet, now = Date.now): Promise<Unfurl> {
  const key = url.href;
  const hit = unfurls.get(key, now());
  if (hit) return Promise.resolve(hit);
  let pending = unfurlsInFlight.get(key);
  if (!pending) {
    pending = gate.run(async () => {
      const value = await unfurlUrl(url, get);
      unfurls.set(key, value, value.title || value.image ? UNFURL_OK_MS : UNFURL_MISS_MS, now());
      return value;
    }, () => emptyUnfurl(url)).finally(() => unfurlsInFlight.delete(key));
    unfurlsInFlight.set(key, pending);
  }
  return pending;
}

// ------------------------------------------------------------- image proxy

const PROXY_TYPES = /^image\/(png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/;
const PROXY_BYTES = 6 * 1024 * 1024;
const images = new Lru<{ type: string; bytes: Buffer }>(48 * 1024 * 1024, (value) => value.bytes.length);
const imagesInFlight = new Map<string, Promise<{ type: string; bytes: Buffer } | null>>();

/**
 * A preview's picture or favicon through the helm: the phone has no direct
 * internet image loader, the web page keeps its origin (and its owner's IP)
 * to itself, and http-only images still show. Same SSRF guard as the page.
 */
export function proxiedImage(url: URL, get: PublicGet = publicGet, now = Date.now): Promise<{ type: string; bytes: Buffer } | null> {
  const key = url.href;
  const hit = images.get(key, now());
  if (hit) return Promise.resolve(hit);
  let pending = imagesInFlight.get(key);
  if (!pending) {
    pending = gate.run(async () => {
      try {
        const reply = await get(url, {
          timeoutMs: 8000, maxBytes: PROXY_BYTES + 1,
          headers: { 'user-agent': UNFURL_USER_AGENT, accept: 'image/avif,image/webp,image/png,image/*;q=0.8' },
          accept: (status, headers) => status >= 200 && status < 300 && PROXY_TYPES.test(header(headers, 'content-type').toLowerCase().split(';')[0].trim()),
        });
        const type = header(reply.headers, 'content-type').toLowerCase().split(';')[0].trim();
        if (reply.status < 200 || reply.status >= 300 || !PROXY_TYPES.test(type) || !reply.body.length || reply.body.length > PROXY_BYTES) return null;
        const value = { type: type === 'image/jpg' ? 'image/jpeg' : type, bytes: reply.body };
        images.set(key, value, 6 * 60 * 60_000, now());
        return value;
      } catch {
        return null;
      }
    }, () => null).finally(() => imagesInFlight.delete(key));
    imagesInFlight.set(key, pending);
  }
  return pending;
}
