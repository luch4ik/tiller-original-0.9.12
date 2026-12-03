/**
 * Unfurl SSRF guard: the helm fetches OpenGraph for agent-produced links, so
 * loopback / RFC1918 / link-local / ULA / userinfo must never leave the box.
 *
 * Run: npm test  (node --test via tsx)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPublicFetchUrl, privateAddress } from './unfurl.js';

test('privateAddress flags loopback, RFC1918, CGNAT, link-local, multicast', () => {
  for (const addr of [
    '0.0.0.0',
    '127.0.0.1',
    '10.1.2.3',
    '192.168.0.9',
    '172.16.0.1',
    '172.31.255.255',
    '169.254.169.254',
    '100.64.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
  ]) {
    assert.equal(privateAddress(addr), true, addr);
  }
});

test('privateAddress allows public v4', () => {
  for (const addr of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.32.0.1', '100.63.255.255']) {
    assert.equal(privateAddress(addr), false, addr);
  }
});

test('IPv4-mapped IPv6 is private in every spelling the URL parser produces', () => {
  // `new URL()` rewrites the dotted mapped form to hex, so a guard that only
  // string-matches "::ffff:127." never fires on a real request.
  for (const addr of [
    '::ffff:127.0.0.1',
    '::ffff:7f00:1', // the same address, as the URL parser hands it over
    '::ffff:10.0.0.5',
    '::ffff:a00:5',
    '::ffff:192.0.2.2',
    '::ffff:c0a8:101',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:172.16.0.1',
    '::ffff:100.64.0.1',
    '::127.0.0.1', // IPv4-compatible
  ]) {
    assert.equal(privateAddress(addr), true, addr);
  }
});

test('assertPublicFetchUrl accepts ordinary public hostnames', async () => {
  // Regression: the guard used to reject every name, because privateAddress()
  // answers true for non-IP strings. Link previews silently returned empty.
  for (const href of ['https://example.com/', 'https://github.com/anthropics']) {
    await assert.doesNotReject(() => assertPublicFetchUrl(new URL(href), async host => {
      assert.ok(['example.com', 'github.com'].includes(host));
      return [{ address: '93.184.216.34' }];
    }), href);
  }
});

test('public names resolving privately, returning no addresses, or failing DNS are refused', async () => {
  const url = new URL('https://example.com/');
  await assert.rejects(() => assertPublicFetchUrl(url, async () => [{ address: '127.0.0.1' }]));
  await assert.rejects(() => assertPublicFetchUrl(url, async () => [{ address: '93.184.216.34' }, { address: '10.0.0.1' }]));
  await assert.rejects(() => assertPublicFetchUrl(url, async () => []));
  await assert.rejects(() => assertPublicFetchUrl(url, async () => { throw new Error('DNS unavailable'); }));
});

test('assertPublicFetchUrl refuses mapped loopback through a real URL', async () => {
  for (const href of [
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:10.0.0.5]/',
    'http://[::ffff:192.0.2.2]/',
  ]) {
    await assert.rejects(() => assertPublicFetchUrl(new URL(href)), Error, href);
  }
});

test('assertPublicFetchUrl refuses non-http, credentials, and private hostnames', async () => {
  const bad = [
    'file:///etc/passwd',
    'ftp://example.com/',
    'http://127.0.0.1/',
    'http://localhost/',
    'http://foo.localhost/x',
    'http://printer.local/',
    'http://vault.internal/',
    'http://192.0.2.2/',
    'http://[::1]/',
    'https://user:pass@example.com/',
  ];
  for (const href of bad) {
    await assert.rejects(() => assertPublicFetchUrl(new URL(href)), Error, href);
  }
});

// ------------------------------------------------------------- metadata

import {
  decodeEntities, decodeHtml, oembedMeta, parseUnfurlHtml, proxiedImage, tagAttributes, unfurlCached, unfurlUrl, youtubeId,
  type PublicGet, type PublicResponse,
} from './unfurl.js';

/** A canned web: URL → response; anything else is unreachable. */
function web(pages: Record<string, Partial<PublicResponse> & { html?: string; json?: unknown }>): PublicGet & { calls: string[] } {
  const calls: string[] = [];
  const get = (async (url: URL, options: any) => {
    calls.push(url.href);
    const page = pages[url.href];
    if (!page) throw new Error('unreachable');
    const headers = page.headers ?? { 'content-type': page.json ? 'application/json' : 'text/html; charset=utf-8' };
    const status = page.status ?? 200;
    if (options.accept && !options.accept(status, headers)) return { status, headers, body: Buffer.alloc(0), url: page.url ?? url };
    const body = page.body ?? Buffer.from(page.json ? JSON.stringify(page.json) : page.html ?? '');
    return { status, headers, body, url: page.url ?? url };
  }) as PublicGet & { calls: string[] };
  get.calls = calls;
  return get;
}

test('the parser reads OpenGraph in any attribute order, with apostrophes, entities and icons', () => {
  const html = `<!doctype html><html><head>
    <title>Fallback &amp; title</title>
    <meta content="Don't Panic: a guide" property="og:title">
    <meta name='description' content='It&#39;s &quot;fine&quot; &mdash; really'>
    <meta property="og:site_name" content=Hitchhiker>
    <meta property="og:image" content="/img/card.png">
    <link rel="icon" href="/favicon.ico">
    <link rel="icon" type="image/png" sizes="96x96" href="/icon-96.png">
    <link rel="apple-touch-icon" href="https://cdn.example.com/touch.png">
  </head><body><meta property="og:title" content="not this"></body></html>`;
  const meta = parseUnfurlHtml(html, new URL('https://example.com/a/b'));
  assert.equal(meta.title, "Don't Panic: a guide");
  assert.equal(meta.description, 'It\'s "fine" — really');
  assert.equal(meta.siteName, 'Hitchhiker');
  assert.equal(meta.image, 'https://example.com/img/card.png');
  assert.equal(meta.favicon, 'https://cdn.example.com/touch.png');
  // Twitter-card and <title> fallbacks; javascript: images are never offered.
  const card = parseUnfurlHtml('<title> Plain   page </title><meta name="twitter:image" content="javascript:alert(1)">', new URL('https://example.org/'));
  assert.equal(card.title, 'Plain page');
  assert.equal(card.image, null);
  assert.equal(card.favicon, 'https://example.org/favicon.ico');
  assert.deepEqual(tagAttributes('<meta property="og:title" content=\'a "b"\' data-x=1>'), { property: 'og:title', content: 'a "b"', 'data-x': '1' });
  assert.equal(decodeEntities('&#x1F600; &#128512; &laquo;x&raquo; &bogus;'), '😀 😀 «x» &bogus;');
});

test('a page in its own charset reads as text, not mojibake', () => {
  const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // "Привет"
  const html = Buffer.concat([Buffer.from('<meta charset="windows-1251"><title>'), cp1251, Buffer.from('</title>')]);
  assert.match(decodeHtml(html), /Привет/);
  assert.match(decodeHtml(Buffer.concat([Buffer.from('<title>'), cp1251, Buffer.from('</title>')]), 'text/html; charset=windows-1251'), /Привет/);
});

test('YouTube, X and friends use oEmbed; a refused oEmbed still yields the page or a thumbnail', async () => {
  for (const href of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1', 'https://youtu.be/dQw4w9WgXcQ', 'https://m.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ']) {
    assert.equal(youtubeId(new URL(href)), 'dQw4w9WgXcQ', href);
  }
  assert.equal(youtubeId(new URL('https://www.youtube.com/@channel')), null);
  const oembed = 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  const ok = await unfurlUrl(new URL('https://youtu.be/dQw4w9WgXcQ'), web({
    [oembed]: { json: { title: 'Never Gonna Give You Up', author_name: 'Rick Astley', provider_name: 'YouTube', thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' } },
  }));
  assert.equal(ok.title, 'Never Gonna Give You Up');
  assert.equal(ok.author, 'Rick Astley');
  assert.equal(ok.kind, 'video');
  assert.equal(ok.siteName, 'YouTube');
  // oEmbed 403 (this laptop's VPN exit): the watch page, then at least the thumbnail.
  const page = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  const fallback = await unfurlUrl(new URL(page), web({ [oembed]: { status: 403, json: {} }, [page]: { html: '<meta property="og:title" content="From the page">' } }));
  assert.equal(fallback.title, 'From the page');
  const bare = await unfurlUrl(new URL(page), web({}));
  assert.equal(bare.image, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  assert.equal(bare.title, null);

  const x = oembedMeta('X', { author_name: 'jack', html: '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">just setting up my twttr<br>&amp; more</p>&mdash; jack (@jack) <a href="https://x.com/jack/status/20">March 21, 2006</a></blockquote>' });
  assert.equal(x!.title, 'jack on X');
  assert.equal(x!.description, 'just setting up my twttr & more');
});

test('media links describe the file; other files their name; failures are cached briefly, hits for hours', async () => {
  const image = await unfurlUrl(new URL('https://cdn.example.com/a/cat%20photo.jpg'), web({
    'https://cdn.example.com/a/cat%20photo.jpg': { headers: { 'content-type': 'image/jpeg' }, body: Buffer.from('jpegbytes') },
  }));
  assert.equal(image.kind, 'image');
  assert.equal(image.title, 'cat photo.jpg');
  assert.equal(image.image, 'https://cdn.example.com/a/cat%20photo.jpg');
  const pdf = await unfurlUrl(new URL('https://example.com/paper.pdf'), web({ 'https://example.com/paper.pdf': { headers: { 'content-type': 'application/pdf' } } }));
  assert.equal(pdf.kind, 'file');
  assert.equal(pdf.title, 'paper.pdf');

  let clock = 1_000_000;
  const now = () => clock;
  const down = web({});
  const miss = await unfurlCached(new URL('https://down.example/x'), down, now);
  assert.equal(miss.title, null);
  await unfurlCached(new URL('https://down.example/x'), down, now);
  assert.equal(down.calls.length, 1, 'a miss is cached');
  clock += 11 * 60_000;
  await unfurlCached(new URL('https://down.example/x'), down, now);
  assert.equal(down.calls.length, 2, '…but only for minutes');

  const up = web({ 'https://up.example/': { html: '<title>Up</title>' } });
  await Promise.all([1, 2, 3].map(() => unfurlCached(new URL('https://up.example/'), up, now)));
  assert.equal(up.calls.length, 1, 'concurrent requests share one fetch');
  clock += 60 * 60_000;
  assert.equal((await unfurlCached(new URL('https://up.example/'), up, now)).title, 'Up');
  assert.equal(up.calls.length, 1, 'a hit lasts hours');
});

test('the image proxy only passes images', async () => {
  const get = web({
    'https://img.example/ok.png': { headers: { 'content-type': 'image/png' }, body: Buffer.from('png') },
    'https://img.example/page': { headers: { 'content-type': 'text/html' }, html: '<script>alert(1)</script>' },
  });
  assert.equal((await proxiedImage(new URL('https://img.example/ok.png'), get))!.type, 'image/png');
  assert.equal(await proxiedImage(new URL('https://img.example/page'), get), null);
  assert.equal(await proxiedImage(new URL('https://img.example/missing.png'), get), null);
});

test('a refusal describes nothing, and a hanging site still answers by the deadline', async () => {
  const refused = await unfurlUrl(new URL('https://habr.com/ru/articles/'), web({
    'https://habr.com/ru/articles/': { status: 403, headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from('Access has been permanently restricted') },
  }));
  assert.equal(refused.kind, 'page');
  assert.equal(refused.title, null);
  const hang: PublicGet = () => new Promise(() => {});
  const started = Date.now();
  const late = await unfurlUrl(new URL('https://slow.example/'), hang, 150);
  assert.equal(late.title, null);
  assert.ok(Date.now() - started < 1000, 'bounded by the budget');
});
