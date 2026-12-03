import test from 'node:test';
import assert from 'node:assert/strict';
import { findLinks, linkify, previewUrls, privateHost, resolveLocalPath, trimLink, withoutCode } from './linkify';

const links = (text: string) => findLinks(text).map((link) => link.kind === 'url' ? `url:${link.href}` : `path:${link.path}`);

test('scheme URLs keep their parentheses and lose sentence punctuation', () => {
  assert.deepEqual(links('See https://en.wikipedia.org/wiki/Tiller_(sailing). Then (https://github.com/x/y), ok?'), [
    'url:https://en.wikipedia.org/wiki/Tiller_(sailing)',
    'url:https://github.com/x/y',
  ]);
  assert.deepEqual(links('PR: https://github.com/anthropics/claude-code/pull/12#discussion_r1!'), ['url:https://github.com/anthropics/claude-code/pull/12#discussion_r1']);
  assert.deepEqual(links('dev server at http://localhost:4173/?token=abc'), ['url:http://localhost:4173/?token=abc']);
  assert.equal(trimLink('https://x.com/a…'), 'https://x.com/a');
  assert.equal(trimLink('https://x.com/a)'), 'https://x.com/a');
});

test('www. and bare domains link; file names that look like domains do not', () => {
  assert.deepEqual(links('go to www.example.com/docs or github.com/anthropics/claude-code and youtu.be/dQw4w9WgXcQ'), [
    'url:https://www.example.com/docs', 'url:https://github.com/anthropics/claude-code', 'url:https://youtu.be/dQw4w9WgXcQ',
  ]);
  assert.deepEqual(links('ya.ru, habr.com and яндекс.рф'), ['url:https://ya.ru', 'url:https://habr.com', 'url:https://яндекс.рф']);
  for (const text of ['README.md', 'setup.py', 'main.rs', 'deploy.sh', 'Safari.app', 'package.json', 'Item.tsx', 'Node.js', 'v2.1.282',
    'e.g. this', 'i.e. that', 'os.path', 'self.app', 'socket.io', 'archive.zip', 'clip.mov', 'mail me at nvx@example.com']) {
    assert.deepEqual(links(text), [], text);
  }
  // Ambiguous TLDs count with a path or a subdomain.
  assert.deepEqual(links('socket.io/docs and my-app.vercel.app and react.dev/learn'), [
    'url:https://socket.io/docs', 'url:https://my-app.vercel.app', 'url:https://react.dev/learn',
  ]);
});

test('local paths: absolute, home, relative, file://; API routes and fractions are not paths', () => {
  assert.deepEqual(links('Saved /home/example/tmp/shot.png and ~/notes/todo.md; edited web/src/lib/linkify.ts.'), [
    'path:/home/example/tmp/shot.png', 'path:~/notes/todo.md', 'path:web/src/lib/linkify.ts',
  ]);
  assert.deepEqual(links('open file:///home/example/My%20Shots/a.png now'), ['path:/home/example/My Shots/a.png']);
  assert.deepEqual(links('`/tmp/x` and (/opt/tiller/current)'), ['path:/tmp/x', 'path:/opt/tiller/current']);
  assert.deepEqual(links('/srv/data/out.mp4, /tmp'), ['path:/srv/data/out.mp4']);
  for (const text of ['POST /api/rpc', 'GET /api/fs/media', 'and/or', 'km/h', '1/2', 'TCP/IP', 'https://x.com/home/a.png']) {
    assert.ok(!links(text).some((link) => link.startsWith('path:')), text);
  }
  assert.deepEqual(findLinks('/home/example/x.png', { paths: false }), []);
});

test('segments rebuild the text exactly', () => {
  const text = 'A https://a.com/x, b /tmp/y.png c github.com/z.';
  const segments = linkify(text);
  assert.equal(segments.map((segment) => segment.text).join(''), text);
  assert.deepEqual(segments.map((segment) => segment.kind), ['text', 'url', 'text', 'path', 'text', 'url', 'text']);
});

test('preview URLs skip code, private hosts and duplicates, and stop at the cap', () => {
  const markdown = [
    'Read https://github.com/a/b and https://github.com/a/b again.',
    '```sh', 'curl https://api.example.com/v1/x', '```',
    'Not `https://inline.example.com`, not http://192.168.1.10/admin or http://localhost:3000.',
    'Then www.youtube.com/watch?v=dQw4w9WgXcQ, x.com/jack/status/20 and https://four.example.com.',
  ].join('\n');
  assert.deepEqual(previewUrls(markdown), [
    'https://github.com/a/b', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://x.com/jack/status/20',
  ]);
  assert.deepEqual(previewUrls('no links here'), []);
  assert.ok(!withoutCode('```\nhttps://a.com\n```\nafter').includes('a.com'));
  assert.ok(withoutCode('```\nunterminated https://a.com').indexOf('a.com') < 0);
  assert.equal(privateHost('fcbarcelona.com'), false);
  assert.equal(privateHost('[fd00::1]'), true);
  assert.equal(privateHost('10.0.0.5'), true);
  assert.equal(privateHost('printer.local'), true);
  assert.equal(privateHost('github.com'), false);
});

test('relative and home paths resolve against the session directory', () => {
  assert.equal(resolveLocalPath('out/shot.png', '/home/example/tiller'), '/home/example/tiller/out/shot.png');
  assert.equal(resolveLocalPath('../wane/a.png', '/home/example/tiller'), '/home/example/wane/a.png');
  assert.equal(resolveLocalPath('~/tmp/a.png', '/home/example/tiller'), '/home/example/tmp/a.png');
  assert.equal(resolveLocalPath('/tmp/../etc/x.png', null), '/etc/x.png');
  assert.equal(resolveLocalPath('a.png', null), null);
  assert.equal(resolveLocalPath('../../../../x.png', '/home'), null);
});
