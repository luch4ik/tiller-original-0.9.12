/**
 * Markdown for answers, reasoning and plans — its own chunk. The parser stack
 * (react-markdown, remark-gfm, micromark, mdast) was a third of the first
 * download for a screen that shows no message at all; messages render as
 * plain text for the moment it takes to arrive (see `Md` in Item.tsx).
 *
 * Links: GFM links `https://…` and `www.…` itself; `remarkLinkify` adds bare
 * domains (`github.com/x`) and local file paths, including a code span that
 * is nothing but a path. A path is not a page: tapping it copies it, and when
 * it is media the inline preview under the message shows the file itself.
 */
import { memo, useContext, useRef, useState } from 'react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { hermesMediaRef, isHermesMediaRef } from '../lib/hermesMedia';
import { ArtifactCwd, ArtifactThread, isInlineMediaRef, isMediaPath, mediaUrl, normalizeLocalPath, proxiedImageUrl } from '../lib/artifacts';
import { findLinks, resolveLocalPath } from '../lib/linkify';
import { copyText } from '../lib/toast';
import { Copy } from './Icons';

/** Path links travel through the markdown tree under a scheme no page uses. */
const PATH_SCHEME = 'tiller-path:';

/** A fenced block with its own copy button — the code, not the message around it. */
function CodeBlock({ children, ...rest }: React.ComponentProps<'pre'>) {
  const pre = useRef<HTMLPreElement>(null);
  return (
    <div className="codeblock">
      <pre ref={pre} {...rest}>{children}</pre>
      <button
        type="button"
        className="codeblock__copy"
        aria-label="Copy code"
        onClick={() => void copyText((pre.current?.textContent ?? '').replace(/\n$/, ''), 'Code copied')}
      >
        <Copy size={14} />
        <span>Copy</span>
      </button>
    </div>
  );
}

type MdNode = { type: string; value?: string; url?: string; children?: MdNode[] };

const pathLink = (path: string, children: MdNode[]): MdNode => ({ type: 'link', url: PATH_SCHEME + encodeURIComponent(path), children });

/** A code span that is exactly one path or URL. Spaces are fine here: the backticks delimit it. */
function codeTarget(value: string): MdNode['url'] | null {
  const text = value.trim();
  if (!text || text.length > 1024 || /[\n`]/.test(text)) return null;
  if (/^(?:\/|~\/|file:\/\/\/)\S/.test(text) && !/^\/\//.test(text)) {
    const local = text.startsWith('file://') ? normalizeLocalPath(text) : text;
    return local ? PATH_SCHEME + encodeURIComponent(local) : null;
  }
  const [link] = findLinks(text);
  if (link && link.start === 0 && link.end === text.length) {
    return link.kind === 'url' ? link.href : PATH_SCHEME + encodeURIComponent(link.path);
  }
  return null;
}

function linkifyChildren(node: MdNode): void {
  if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
  const out: MdNode[] = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type === 'text' && child.value) {
      const links = findLinks(child.value);
      if (!links.length) { out.push(child); continue; }
      changed = true;
      let at = 0;
      for (const link of links) {
        if (link.start > at) out.push({ type: 'text', value: child.value.slice(at, link.start) });
        const label: MdNode[] = [{ type: 'text', value: link.text }];
        out.push(link.kind === 'url' ? { type: 'link', url: link.href, children: label } : pathLink(link.path, label));
        at = link.end;
      }
      if (at < child.value.length) out.push({ type: 'text', value: child.value.slice(at) });
    } else if (child.type === 'inlineCode' && child.value) {
      const url = codeTarget(child.value);
      if (url) { changed = true; out.push({ type: 'link', url, children: [child] }); } else out.push(child);
    } else {
      linkifyChildren(child);
      out.push(child);
    }
  }
  if (changed) node.children = out;
}

function remarkLinkify() {
  return (tree: MdNode) => linkifyChildren(tree);
}

/** Path links survive react-markdown's URL sanitising; everything else keeps the default rules. */
function urlTransform(url: string, key: string): string {
  if (url.startsWith(PATH_SCHEME)) return url;
  // `file://` media in an image is read through the media route, never fetched directly.
  if (key === 'src' && /^file:\/\/\//i.test(url)) return url;
  return defaultUrlTransform(url);
}

function PathText({ path, children }: { path: string; children: React.ReactNode }) {
  return (
    <button type="button" className="pathlink" title={path} onClick={() => void copyText(path, 'Path copied')}>
      {children}
    </button>
  );
}

/** An image in prose: remote ones through the helm, relative ones from the session folder. */
function MdImage({ src, alt }: { src: string; alt: string }) {
  const threadId = useContext(ArtifactThread);
  const cwd = useContext(ArtifactCwd);
  const [failed, setFailed] = useState(false);
  if (failed) return alt ? <span className="md-image-alt">{alt}</span> : null;
  // Host files, Hermes refs and inline refs are previewed under the message (Item.tsx) with
  // their name and an open link; drawing them here as well showed every image twice.
  if (isHermesMediaRef(src) || hermesMediaRef(src) || isInlineMediaRef(src) || normalizeLocalPath(src)) {
    return alt ? <span className="md-image-alt">{alt}</span> : null;
  }
  let url: string | null = null;
  if (/^https?:\/\//i.test(src)) url = proxiedImageUrl(src);
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(src) && isMediaPath(src)) {
    const local = resolveLocalPath(src, cwd);
    url = local ? mediaUrl(local, threadId) : null;
  }
  if (!url) return alt ? <span className="md-image-alt">{alt}</span> : null;
  return <img className="md-image" src={url} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

/** `[Video](/hermes-media/…)` is the helm's own media reference, not a page: the
 * caption opens the bytes through the authenticated media route. */
function MdLink({ href, children }: { href?: string; children: React.ReactNode }) {
  const threadId = useContext(ArtifactThread);
  if (typeof href !== 'string' || !href) return <>{children}</>;
  if (href.startsWith(PATH_SCHEME)) {
    let path = href.slice(PATH_SCHEME.length);
    try { path = decodeURIComponent(path); } catch { /* keep it encoded */ }
    return <PathText path={path}>{children}</PathText>;
  }
  if (isHermesMediaRef(href) || isInlineMediaRef(href)) {
    return <a href={mediaUrl(href, threadId)} target="_blank" rel="noreferrer noopener">{children}</a>;
  }
  const local = normalizeLocalPath(href);
  if (local) {
    return isMediaPath(local)
      ? <a href={mediaUrl(local, threadId)} target="_blank" rel="noreferrer noopener" title={local}>{children}</a>
      : <PathText path={local}>{children}</PathText>;
  }
  const external = /^https?:\/\//i.test(href);
  return <a href={href} {...(external ? { target: '_blank', rel: 'noreferrer noopener' } : {})}>{children}</a>;
}

const COMPONENTS = {
  a({ node: _node, href, children }: any) {
    return <MdLink href={href}>{children}</MdLink>;
  },
  img({ node: _node, src, alt }: any) {
    return typeof src === 'string' && src ? <MdImage src={src} alt={typeof alt === 'string' ? alt : ''} /> : null;
  },
  pre({ node: _node, ...rest }: any) {
    return <CodeBlock {...rest} />;
  },
};

const PLUGINS = [remarkGfm, remarkLinkify];

const MarkdownText = memo(function MarkdownText({ text }: { text: string }) {
  return <Markdown remarkPlugins={PLUGINS} components={COMPONENTS} urlTransform={urlTransform}>{text}</Markdown>;
});

export default MarkdownText;
