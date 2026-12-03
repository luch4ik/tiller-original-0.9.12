/**
 * One transcript item. Agent work reads as one line per step — glyph, what
 * it did, the result, how long — with the raw command, diff or tool payload
 * one tap away; prose reads as prose. Runs of finished steps fold into one
 * row (`StepGroup`, see `foldSteps` in lib/turns.ts).
 */
import { lazy, memo, Suspense, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { tr, useTranslation } from '../lib/i18n';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {backgroundReceipt} from '../lib/backgroundReceipt';
import {BackgroundReceipt} from './BackgroundReceipt';
import {
  countDiff,
  labelOf,
  oneLine,
  shortenPath,
  stripShellWrapper,
} from '../lib/format';
import { cachedUnfurl, unfurl, type Unfurl } from '../lib/client';
import {
  artifactKind, artifactLabel, ArtifactCwd, ArtifactThread, commandOutputMedia, extractArtifactPathsFromText,
  extractStructuredArtifactPaths, isInlineMediaRef, isMediaPath, isServablePath, mediaUrl, normalizeLocalPath, proxiedImageUrl, TurnMedia, uniquePaths,
  type ArtifactKind,
} from '../lib/artifacts';
import { findLinks, linkify, previewUrls, resolveLocalPath, withoutCode } from '../lib/linkify';
import { useItemMenu } from '../lib/itemMenu';
import { POP, unfold } from '../lib/motion';
import { useEvidenceDefault } from '../lib/preferences';
import type { TItem } from '../lib/protocol';
import { stepDuration, stepState, summarizeSteps, type DeliveryStage, type StepState } from '../lib/turns';
import { useLongPress } from '../lib/useLongPress';
import { ChevronRight, Copy, Dots } from './Icons';
import { toolArgumentsText, toolEvidenceText, toolInputPreview } from '../lib/toolPresentation';
import { usePlainActivity } from '../lib/preferences';
import { fallbackNarration, TOOL_TYPES, useNarration } from '../lib/toolNarration';
import { capText, kilobytes, TEXT_CAP_MAX } from '../lib/textCap';
import { hermesMediaRef, isHermesMediaRef } from '../lib/hermesMedia';
import { copyText } from '../lib/toast';
import { reasoningLabel, reasoningText, tailLines } from '../lib/reasoning';

type ItemProps = {
  item: TItem;
  active: boolean;
  /** Mount with no entrance at all — for history paged in above the fold. */
  instant?: boolean;
  /** Delivery stage of a user row (see `deliveryStage`); `done` shows nothing. */
  stage?: DeliveryStage;
  /** Replace-and-retry for a user row whose turn failed. */
  onResend?: (itemId: string) => void;
};

/** The markdown stack is its own chunk (Markdown.tsx); it starts loading as
    soon as this module does, and a message shows as plain text until it lands. */
const loadMarkdown = () => import('./Markdown');
const MarkdownText = lazy(loadMarkdown);
if (typeof window !== 'undefined') void loadMarkdown().catch(() => undefined);

const Md = memo(function Md({ text }: { text: string }) {
  return (
    <Suspense fallback={<p className="md-plain">{text}</p>}>
      <MarkdownText text={text} />
    </Suspense>
  );
});

/**
 * Head + tail of a big blob with a "show all" that still stops at 200 KB —
 * a multi-megabyte tool result must never be handed to the layout engine whole.
 */
function CappedText({ text, render }: { text: string; render: (shown: string) => ReactNode }) {
  const [all, setAll] = useState(false);
  const capped = all ? capText(text, TEXT_CAP_MAX) : capText(text);
  return (
    <>
      {render(capped.text)}
      {capped.hidden > 0 && (
        <button type="button" className="term__more" disabled={all} onClick={() => setAll(true)}>
          ⋯ {kilobytes(capped.hidden)} hidden{all ? '' : ' · show all'}
        </button>
      )}
    </>
  );
}

/** A persisted default with a per-row override that survives streaming updates. */
function useEvidenceDisclosure(forceOpen = false, active = false) {
  const preference = useEvidenceDefault();
  const [manual, setManual] = useState<boolean | null>(null);
  useEffect(() => setManual(null), [preference]);
  const open = manual ?? (forceOpen || (!active && preference === 'expanded'));
  return { open, toggle: () => setManual(!open) };
}

// ------------------------------------------------------------ link cards

const LINK_CARD_CAP = 3;

/** A URL on one line: host, then as much of the path as fits. */
function linkLabel(href: string): { host: string; rest: string } {
  try {
    const url = new URL(href);
    return { host: url.host.replace(/^www\./, ''), rest: decodeURIComponent(url.pathname + url.search).replace(/\/$/, '') };
  } catch {
    return { host: href, rest: '' };
  }
}

/**
 * A preview for one link, laid out at its final size from the first frame:
 * the placeholder, the card and the no-metadata fallback share one box, so
 * nothing below moves when metadata lands (or never does).
 */
function LinkCard({ url }: { url: string }) {
  const [meta, setMeta] = useState<Unfurl | null | undefined>(() => cachedUnfurl(url));
  const [imageFailed, setImageFailed] = useState(false);
  const [iconFailed, setIconFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setImageFailed(false);
    setIconFailed(false);
    if (cachedUnfurl(url) === undefined) setMeta(undefined);
    void unfurl(url).then((data) => { if (live) setMeta(data); });
    return () => { live = false; };
  }, [url]);

  const label = linkLabel(url);
  const loading = meta === undefined;
  const title = meta?.title || null;
  const image = meta?.image && !imageFailed ? proxiedImageUrl(meta.image) : null;
  const icon = meta?.favicon && !iconFailed ? proxiedImageUrl(meta.favicon) : null;
  const site = meta?.siteName || meta?.host || label.host;
  const byline = [site, meta?.author && meta.author !== site ? meta.author : null].filter(Boolean).join(' · ');
  return (
    <a className="linkcard" href={url} target="_blank" rel="noreferrer noopener" data-loading={loading || undefined} data-kind={meta?.kind ?? undefined} title={url}>
      <span className="linkcard__thumb" aria-hidden>
        {image ? <img className="linkcard__img" src={image} alt="" loading="lazy" decoding="async" onError={() => setImageFailed(true)} />
          : icon ? <img className="linkcard__icon" src={icon} alt="" loading="lazy" decoding="async" onError={() => setIconFailed(true)} />
            : <span className="linkcard__glyph">{(site[0] ?? '↗').toUpperCase()}</span>}
        {meta?.kind === 'video' && image && <span className="linkcard__play">▶</span>}
      </span>
      <span className="linkcard__main">
        <span className="linkcard__title">{loading ? <span className="linkcard__line shimmer" /> : title ?? (label.rest || label.host)}</span>
        <span className="linkcard__desc">{loading ? <span className="linkcard__line linkcard__line--short shimmer" /> : meta?.description ?? (title ? label.rest : '')}</span>
        <span className="linkcard__host">
          {icon && image && <img className="linkcard__favicon" src={icon} alt="" loading="lazy" onError={() => setIconFailed(true)} />}
          {byline}
        </span>
      </span>
    </a>
  );
}

/** Up to three previews for a settled message's links (not code, not private hosts, not media the helm shows itself). */
function LinkCards({ text, active }: { text: string; active?: boolean }) {
  const urls = useMemo(() => (active ? [] : previewUrls(text, LINK_CARD_CAP, (href) => hermesMediaRef(href) !== null)), [text, active]);
  if (urls.length === 0) return null;
  return (
    <div className="linkcards">
      {urls.map((url) => (
        <LinkCard key={url} url={url} />
      ))}
    </div>
  );
}

/** A local path in text: tap copies it (the media route serves media only; a preview shows below when it is media). */
function PathLink({ text, path }: { text: string; path: string }) {
  return (
    <button type="button" className="pathlink" title={path} onClick={(event) => { event.stopPropagation(); void copyText(path, 'Path copied'); }}>
      {text}
    </button>
  );
}

/** Plain text with links and paths made tappable — for user bubbles and terminal output. */
function Linkified({ text, paths = true }: { text: string; paths?: boolean }) {
  const segments = useMemo(() => linkify(text, { paths }), [text, paths]);
  return (
    <>
      {segments.map((segment, i) =>
        segment.kind === 'url' ? (
          <a key={i} href={segment.href} target="_blank" rel="noreferrer noopener">{segment.text}</a>
        ) : segment.kind === 'path' ? (
          <PathLink key={i} text={segment.text} path={segment.path} />
        ) : (
          <span key={i}>{segment.text}</span>
        ),
      )}
    </>
  );
}

// ---------------------------------------------------------------- messages

/** Faint, right-aligned delivery stage under the bubble; failed offers a retry. */
function UserState({ stage, onRetry }: { stage: DeliveryStage; onRetry?: () => void }) {
  if (stage === 'done') return null;
  return (
    <span className="user__state" data-stage={stage} role="status">
      {stage === 'sending' && tr('sending…')}
      {stage === 'sent' && tr('sent')}
      {stage === 'failed' && (
        <>
          {tr('failed')} ·{' '}
          <button type="button" className="user__state-act" onClick={onRetry}>
            {tr('retry')}
          </button>
        </>
      )}
    </span>
  );
}

/** One attached or pasted picture; a missing file says so instead of a broken-image icon. */
function UserImage({ src, name }: { src: string; name: string }) {
  const [failed, setFailed] = useState(false);
  const [wide, setWide] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (failed) return <span className="user__img-missing" title={name}>▣ {name || tr('image')} · {tr('unavailable')}</span>;
  return (
    <button type="button" className="user__img-button" data-wide={wide || undefined} aria-label={wide ? `Shrink ${name}` : `Expand ${name}`} onClick={() => setWide((value) => !value)}>
      <img className="user__img" alt={name || 'attachment'} loading="lazy" decoding="async" src={src} onError={() => setFailed(true)} />
    </button>
  );
}

function userImageSource(part: any, threadId: string | null): { src: string; name: string } | null {
  if (part?.type === 'localImage') {
    const path = normalizeLocalPath(part.path);
    return path ? { src: mediaUrl(path, threadId), name: String(part.name ?? artifactLabel(path).name) } : null;
  }
  const url = typeof part?.url === 'string' ? part.url : '';
  // A Hermes attachment named by the gateway's public URL is a workspace file the helm serves itself.
  const hermes = url ? hermesMediaRef(url) : null;
  if (hermes) return { src: mediaUrl(hermes, threadId), name: url.split('/').pop() ?? 'image' };
  if (/^https?:\/\//i.test(url)) return { src: proxiedImageUrl(url), name: linkLabel(url).rest.split('/').pop() ?? '' };
  return /^data:image\//i.test(url) ? { src: url, name: 'image' } : null;
}

function UserMessage({ item, stage, onResend }: { item: any; stage?: DeliveryStage; onResend?: (itemId: string) => void }) {
  const threadId = useContext(ArtifactThread);
  const parts: any[] = item.content ?? [];
  const text = parts
    .map((part: any) => (part?.type === 'text' ? part.text : ''))
    .join('')
    .trim();
  const images = parts.filter((p: any) => p?.type === 'localImage' || p?.type === 'image')
    .map((part) => userImageSource(part, threadId)).filter((image): image is { src: string; name: string } => image !== null);
  if (!text && images.length === 0) return null;
  return (
    <div className="user" data-steered={item.steered ? '' : undefined}>
      {item.steered && <span className="user__tag">{item.steerDelivery === 'sending' ? 'Sending correction…' : item.steerDelivery === 'failed' ? 'Not delivered · copy and resend' : item.steerDelivery === 'undelivered' ? 'Not delivered · edit and send again' : item.steerDelivery === 'accepted' ? 'Correction accepted · may wait for tools' : 'Mid-turn correction'}</span>}
      {images.map((image, i) => <UserImage key={image.src + i} src={image.src} name={image.name} />)}
      {text && (
        <div className="user__row">
          <MoreButton item={item} label={tr('Message actions')} />
          <div className="user__bubble">
            <Linkified text={text} />
          </div>
        </div>
      )}
      {text && <LinkCards text={text} />}
      {stage && <UserState stage={stage} onRetry={onResend ? () => onResend(item.id) : undefined} />}
    </div>
  );
}

/** Questions an async codex message leaves for the owner (`agentMessage.questions`,
 * codex 0.163); they are answered with an ordinary message, so they only render. */
function asyncQuestions(questions: unknown): string {
  if (!Array.isArray(questions)) return '';
  return questions
    .map((question: any) => {
      const title = typeof question?.title === 'string' ? question.title.trim() : '';
      const options = Array.isArray(question?.options)
        ? question.options.filter((option: unknown) => typeof option === 'string' && option.trim())
        : [];
      return title ? `- ${title}${options.length ? ` — ${options.join(' · ')}` : ''}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

function AgentMessage({ item, active }: { item: any; active: boolean }) {
  const text = String(item.text ?? '');
  const cwd = useContext(ArtifactCwd);
  const shown = useContext(TurnMedia);
  const artifacts = useMemo(() => extractArtifactPathsFromText(text).filter((path) => !shown.has(path)), [text, shown]);
  // `out/shot.png` names a file in the session's folder; it may not exist, so it fails quietly.
  const guessed = useMemo(() => (active ? [] : relativeMediaPaths(text, cwd).filter((path) => !artifacts.includes(path) && !shown.has(path))), [text, cwd, active, artifacts, shown]);
  const questions = asyncQuestions(item.questions);
  const receipt = backgroundReceipt(text);
  if (receipt) return <BackgroundReceipt receipt={receipt}>{artifacts.length > 0 && <InlineArtifacts paths={artifacts} />}</BackgroundReceipt>;
  return (
    <div className="prose">
      <Md text={text} />
      {questions && <Md text={questions} />}
      {active && <span className="caret" aria-hidden />}
      {artifacts.length > 0 && <InlineArtifacts paths={artifacts} active={active} />}
      {guessed.length > 0 && <InlineArtifacts paths={guessed} quiet />}
      <LinkCards text={text} active={active} />
    </div>
  );
}

// --------------------------------------------------------------- reasoning

/** A live step shows its newest thinking in a window this tall: it builds up
 *  instead of one line replacing itself, and folds away when the step ends. */
const REASONING_LIVE_LINES = 4;

function Reasoning({ item, active }: { item: any; active: boolean }) {
  const { open, toggle } = useEvidenceDisclosure(false, active);
  const text = reasoningText(item);
  const live = active || (item.status === 'inProgress' && item.completedAtMs == null);
  if (!text && !live) return null;

  const label = reasoningLabel(item, live);
  const tail = live && !open ? tailLines(text, REASONING_LIVE_LINES) : '';

  return (
    <div className="think" data-live={live || undefined}>
      <button
        type="button"
        className="metaline metaline--tap"
        aria-expanded={open}
        onClick={toggle}
      >
        <span className="metaline__glyph">∴</span>
        <motion.span
          key={live ? 'live' : 'settled'}
          className={live ? 'metaline__live shimmer' : 'metaline__title'}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.25 }}
        >
          {label}
        </motion.span>
        <ChevronRight size={11} className="metaline__chevron" />
      </button>
      <AnimatePresence initial={false}>
        {tail && (
          <motion.div className="think__body" {...unfold}>
            <div className="think__inner think__live">{tail}</div>
          </motion.div>
        )}
        {open && text && (
          <motion.div className="think__body" {...unfold}>
            <div className="think__inner">
              <Md text={text} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ------------------------------------------------------------------- steps

const TERM_COLLAPSE_LINES = 10;

/** The command and its output — the raw evidence under a command step. */
function CommandDetail({ item, running }: { item: any; running: boolean }) {
  const [allLines, setAllLines] = useState(false);
  const outRef = useRef<HTMLDivElement>(null);
  // While streaming only the tail is painted — a chatty build log must not
  // re-layout megabytes per delta. The 10-line collapse takes over at exit.
  const raw: string = item.aggregatedOutput ?? '';
  const output = (running ? raw.slice(-20_000) : raw).replace(/\s+$/, '');

  // Follow the tail while output streams, like a real terminal.
  useEffect(() => {
    const node = outRef.current;
    if (node && running) node.scrollTop = node.scrollHeight;
  }, [output, running]);

  const lines = output ? output.split('\n') : [];
  const overflow = !running && !allLines && lines.length > TERM_COLLAPSE_LINES;
  const shown = overflow ? lines.slice(0, TERM_COLLAPSE_LINES - 2).join('\n') : output;
  const command = stripShellWrapper(String(item.command ?? ''));

  return (
    <div className="block term" data-running={running || undefined}>
      <div className="term__head">
        <pre className="tool__detail term__cmd">{command}</pre>
        {!running && output && (
          <button type="button" className="term__copy" aria-label="Copy output" onClick={() => void copyText(output, 'Output copied')}>
            <Copy size={13} />
          </button>
        )}
      </div>
      <div className="term__out" ref={outRef} data-follow={running || undefined}>
        {shown ? (running ? shown : <Linkified text={shown} paths={false} />) : (running ? '…' : '(no output)')}
      </div>
      {overflow && (
        <button type="button" className="term__more" onClick={() => setAllLines(true)}>
          ⋯ {lines.length - (TERM_COLLAPSE_LINES - 2)} more lines
        </button>
      )}
    </div>
  );
}

const DIFF_CAP = 240;

/**
 * `forceKind` covers codex's add/delete changes, whose `diff` is the raw file
 * body with no +/- prefixes — every line is one kind. Lines render still: a
 * cascade per line was a spring per line, and a 240-line hunk is 240 springs.
 */
function Diff({ text, forceKind }: { text: string; forceKind?: 'add' | 'del' }) {
  const [all, setAll] = useState(false);
  const lines = text.replace(/\n$/, '').split('\n');
  const shown = all ? lines : lines.slice(0, DIFF_CAP);

  return (
    <div className="diff">
      {shown.map((line, i) => {
        const kind =
          forceKind ??
          (line.startsWith('@@')
            ? 'meta'
            : line.startsWith('+') && !line.startsWith('+++')
              ? 'add'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'del'
                : 'ctx');
        const sign = kind === 'add' ? '+' : kind === 'del' ? '−' : '';
        const body = !forceKind && (kind === 'add' || kind === 'del') ? line.slice(1) : line;
        return (
          <div className="diff__line" data-kind={kind} key={i}>
            <span className="diff__sign">{sign}</span>
            <span className="diff__text">{body || ' '}</span>
          </div>
        );
      })}
      {!all && lines.length > DIFF_CAP && (
        <button type="button" className="term__more" onClick={() => setAll(true)}>
          ⋯ show all {lines.length} lines
        </button>
      )}
    </div>
  );
}

type ChangeStat = { path: string; kind: string | null; diff: string; forceKind?: 'add' | 'del'; added: number; removed: number };

function changeStats(item: any): ChangeStat[] {
  const changes: any[] = item.changes ?? [];
  return changes.map((change) => {
    const diff = change.unifiedDiff ?? change.diff ?? '';
    const kind = labelOf(change.kind);
    // add/delete changes carry raw content, not a +/- unified diff.
    const forceKind = kind === 'add' ? 'add' : kind === 'delete' ? 'del' : undefined;
    const lineCount = diff ? diff.replace(/\n$/, '').split('\n').length : 0;
    const { added, removed } = forceKind
      ? { added: forceKind === 'add' ? lineCount : 0, removed: forceKind === 'del' ? lineCount : 0 }
      : countDiff(diff);
    return { path: String(change.path ?? 'file'), kind, diff, forceKind, added, removed };
  });
}

/** Changed files, each with its own counts; one opens to its diff. */
function FileChangeDetail({ item }: { item: any }) {
  const stats = useMemo(() => changeStats(item), [item.changes]);
  const [open, setOpen] = useState<number | null>(stats.length === 1 ? 0 : null);
  if (stats.length === 0) return null;
  return (
    <div className="ops">
      {stats.map((change, index) => {
        const isOpen = open === index;
        const { head, name } = shortenPath(change.path);
        return (
          <div key={change.path + index}>
            <button
              type="button"
              className="op"
              data-open={isOpen || undefined}
              aria-expanded={change.diff ? isOpen : undefined}
              onClick={() => change.diff && setOpen(isOpen ? null : index)}
            >
              <span className="op__kind">{change.kind === 'delete' ? '−' : change.kind === 'add' ? '+' : '±'}</span>
              <span className="op__path" title={change.path}>
                {head}
                <b>{name}</b>
              </span>
              <span className="op__stat">
                {change.added > 0 && <b className="plus">+{change.added}</b>}
                {change.removed > 0 && <b className="minus">−{change.removed}</b>}
              </span>
            </button>
            <AnimatePresence initial={false}>
              {isOpen && change.diff && (
                <motion.div className="block ops__diff" {...unfold}>
                  <Diff text={change.diff} forceKind={change.forceKind} />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        );
      })}
    </div>
  );
}

/** Input, result and error of an MCP or dynamic tool call. */
function toolSections(item: any): { label: string; text: string }[] {
  const parts: { label: string; text: string }[] = [];
  if (item.error) parts.push({ label: 'Error', text: toolEvidenceText(item.error) });
  if (item.arguments !== undefined && item.arguments !== null) {
    try {
      parts.push({ label: 'Input', text: toolArgumentsText(item.arguments) });
    } catch {
      /* unserialisable */
    }
  }
  const result = item.result?.content ?? item.contentItems ?? item.result;
  if (result !== undefined && result !== null) {
    try {
      parts.push({ label: 'Result', text: toolEvidenceText(result) });
    } catch {
      /* unserialisable */
    }
  }
  return parts.filter(part => part.text.trim());
}

function ToolDetail({ item, sections }: { item: any; sections: { label: string; text: string }[] }) {
  return (
    <div className="block tool-call__evidence">
      <div className="tool-call__provenance">{[item.tool || 'Tool', item.server ?? item.namespace].filter(Boolean).join(' · ')}</div>
      {sections.map(part => (
        <section className="tool-call__section" data-error={part.label === 'Error' || undefined} key={part.label} aria-label={tr(part.label)}>
          <h4 className="tool-call__section-label">{part.label === 'Error' && <span aria-hidden>✕ </span>}{tr(part.label)}</h4>
          <CappedText
            text={part.text}
            render={(shown) => <pre className="tool__detail" tabIndex={0} aria-label={part.label + ' content'}><Linkified text={shown} paths={false} /></pre>}
          />
        </section>
      ))}
    </div>
  );
}

const STEP_GLYPH: Record<StepState, string> = { done: '✓', failed: '✕', declined: '−', unknown: '·', running: '' };
const STEP_WORD: Record<StepState, string> = { done: 'completed', failed: 'failed', declined: 'declined', unknown: 'status unknown', running: 'running' };

/** The raw form of a step, for people who switched plain-language activity off. */
function rawLabel(item: any): string {
  if (item.type === 'commandExecution') return oneLine(stripShellWrapper(String(item.command ?? '')), 160) || 'Terminal';
  if (item.type === 'fileChange') return changeStats(item).map((c) => shortenPath(c.path).name).join(', ') || 'edit';
  const preview = toolInputPreview(item.arguments);
  return [item.tool || 'Tool', preview].filter(Boolean).join(' · ');
}

/** What came of a step, in a word or two. Success is the green check alone. */
function stepResult(item: any, state: StepState): string | null {
  if (state === 'declined') return tr('declined');
  if (state === 'unknown') return tr('status unknown');
  if (item.type === 'commandExecution') {
    if (state === 'failed') return typeof item.exitCode === 'number' ? `exit ${item.exitCode}` : tr('failed');
    return null;
  }
  if (item.type === 'fileChange') {
    if (state === 'failed') return tr('failed');
    const stats = changeStats(item);
    const added = stats.reduce((n, c) => n + c.added, 0);
    const removed = stats.reduce((n, c) => n + c.removed, 0);
    return [added ? `+${added}` : '', removed ? `−${removed}` : ''].filter(Boolean).join(' ') || null;
  }
  return state === 'failed' ? tr('failed') : null;
}

/**
 * One step, one line: status glyph, what it did, the result, how long it took.
 * Plain-language mode names the step in words (the helm's narration, or a
 * label read off the command itself); otherwise the raw command shows.
 */
function StepRow({ item, active }: { item: any; active: boolean }) {
  const plain = usePlainActivity();
  const state = stepState(item, active);
  const running = state === 'running';
  const narration = useNarration(item, plain && TOOL_TYPES.has(item.type));
  const fallback = fallbackNarration(item);
  const label = !plain
    ? rawLabel(item)
    : running
      ? narration?.doing || fallback.doing
      : narration?.done || (state === 'done' ? fallback.done : fallback.doing);
  // A command streams into view while it runs; finished work starts folded.
  const { open, toggle } = useEvidenceDisclosure(false, running);
  const sections = useMemo(() => (TOOL_TYPES.has(item.type) && item.type !== 'commandExecution' && item.type !== 'fileChange' ? toolSections(item) : []),
    [item.type, item.arguments, item.result, item.contentItems, item.error]);
  const artifacts = useMemo(() => stepArtifacts(item, running), [item.type, item.arguments, item.result, item.contentItems, item.aggregatedOutput, running]);
  const detail = item.type === 'commandExecution' ? <CommandDetail item={item} running={running} />
    : item.type === 'fileChange' ? (item.changes?.length ? <FileChangeDetail item={item} /> : null)
      : sections.length ? <ToolDetail item={item} sections={sections} /> : null;
  const result = running ? null : stepResult(item, state);
  const time = running ? null : stepDuration(item.durationMs);

  return (
    <div className="step" data-state={state} data-live={running || undefined}>
      <button
        type="button"
        className="step__row"
        aria-expanded={detail ? open : undefined}
        disabled={!detail}
        onClick={detail ? toggle : undefined}
      >
        <span className="step__glyph" data-state={state} aria-hidden>{STEP_GLYPH[state]}</span>
        <span className="visually-hidden">{tr(STEP_WORD[state])}: </span>
        <span className="step__label" data-raw={!plain || undefined} title={label}>{label}</span>
        {result && <span className="step__result">{result}</span>}
        {time && <span className="step__time">{time}</span>}
      </button>
      <AnimatePresence initial={false}>
        {open && detail && (
          <motion.div className="step__detail" {...unfold}>{detail}</motion.div>
        )}
      </AnimatePresence>
      {artifacts.length > 0 && <InlineArtifacts paths={artifacts} active={active} />}
    </div>
  );
}

/**
 * A folded run of finished steps: "Ran 14 commands, edited 3 files · 2m 10s".
 * Its rows mount only when opened, so a long run costs one line until then.
 */
export function StepGroup({ items, children }: { items: TItem[]; children: ReactNode }) {
  const preference = useEvidenceDefault();
  const [open, setOpen] = useState(preference === 'expanded');
  const summary = useMemo(() => summarizeSteps(items), [items]);
  const state: StepState = summary.failed ? 'failed' : 'done';
  const time = stepDuration(summary.durationMs);
  return (
    <div className="stepgroup" data-open={open || undefined}>
      <button type="button" className="step__row stepgroup__row" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="step__glyph" data-state={state} aria-hidden>{STEP_GLYPH[state]}</span>
        <span className="step__label">{tr(summary.label)}</span>
        {summary.failed > 0 && <span className="step__result">{summary.failed} {tr('failed')}</span>}
        {time && <span className="step__time">{time}</span>}
        <ChevronRight size={12} className="step__chev" />
      </button>
      {open && <div className="stepgroup__items">{children}</div>}
    </div>
  );
}

// ---------------------------------------------------------- local shell --

/** A `!command` the human ran directly — no turn, no approvals, just bytes. */
function LocalTerm({ item }: { item: any }) {
  const outRef = useRef<HTMLDivElement>(null);
  const running = item.exitCode == null;
  const { open, toggle } = useEvidenceDisclosure(false, running);
  const output: string = (item.output ?? '').replace(/\s+$/, '');

  useEffect(() => {
    const node = outRef.current;
    if (node && running) node.scrollTop = node.scrollHeight;
  }, [output, running]);

  return (
    <div
      className="item"
      data-live={running || undefined}
      data-tone={running ? undefined : item.exitCode === 0 ? 'ok' : 'bad'}
    >
      <button
        type="button"
        className="metaline metaline--tap"
        aria-expanded={open}
        onClick={toggle}
      >
        <span className="metaline__glyph metaline__glyph--run" data-running={running || undefined}>
          !
        </span>
        <span className="metaline__label">shell</span>
        <span className="metaline__target">{oneLine(String(item.command ?? ''), 72)}</span>
        <motion.span
          key={running ? 'running' : `done-${item.exitCode}`}
          className="metaline__trail"
          initial={{ opacity: 0, scale: 0.75 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={POP}
        >
          {running ? 'running' : `exit ${item.exitCode}`}
        </motion.span>
        <ChevronRight size={11} className="metaline__chevron" />
      </button>
      <AnimatePresence initial={false}>
        {open && (output || running) && (
          <motion.div className="block term" data-running={running || undefined} {...unfold}>
            <CappedText
              text={output}
              render={(shown) => (
                <div className="term__out" ref={outRef} data-follow={running || undefined}>
                  {shown || '…'}
                </div>
              )}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ------------------------------------------------------------------ studio

const GEN_GLYPH: Record<string, string> = { image: '✦', speech: '♪', video: '▶' };

/** A `/img` `/tts` `/video` generation — resolves into media or an error. */
function GenItem({ item }: { item: any }) {
  const working = item.status === 'working' || (item.status !== 'failed' && !item.path);
  const artifactPath = normalizeLocalPath(item.path);

  return (
    <div className="item" data-tone={item.status === 'failed' ? 'bad' : undefined}>
      <div className="metaline">
        <span className="metaline__glyph" data-running={working || undefined}>
          {GEN_GLYPH[item.kind] ?? '✦'}
        </span>
        <span className="metaline__label">{item.kind}</span>
        <span className="metaline__target">{oneLine(String(item.prompt ?? ''), 64)}</span>
        <span className="metaline__trail">
          {working ? (item.taskId ? 'rendering' : 'working') : item.status}
        </span>
      </div>

      {working && (
        <div className="block term" data-running>
          <div className="term__out">
            <span className="shimmer">{item.kind === 'video' ? 'rendering — minutes, not seconds' : 'generating'}</span>
          </div>
        </div>
      )}
      {item.status === 'failed' && item.error && (
        <div className="block">
          <div className="term__out">{String(item.error)}</div>
        </div>
      )}
      {artifactPath && <ArtifactSurface filePath={artifactPath} />}
    </div>
  );
}

// -------------------------------------------------------------- slim rows

function MetaRow({
  glyph,
  label,
  target,
  active,
}: {
  glyph: string;
  label: string;
  target?: string;
  active?: boolean;
}) {
  return (
    <div className="item" data-live={active || undefined}>
      <div className="metaline">
        <span className="metaline__glyph">{glyph}</span>
        <span className="metaline__label">{label}</span>
        {target && <span className="metaline__target">{target}</span>}
      </div>
    </div>
  );
}

function SysRow({ glyph, text, tone }: { glyph: string; text: string; tone?: string }) {
  return (
    <div className="sysrow" data-tone={tone}>
      <span className="sysrow__glyph">{glyph}</span>
      {text}
    </div>
  );
}

// ---------------------------------------------------------------- artifacts

/** Media a step produced: a tool's result paths, a command's "saved to …" lines. */
function stepArtifacts(item: any, running: boolean): string[] {
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    return uniquePaths([
      ...extractStructuredArtifactPaths(item.arguments).filter((path) => isHermesMediaRef(path) || isInlineMediaRef(path)),
      ...extractStructuredArtifactPaths([item.result, item.contentItems]),
    ]);
  }
  if (item.type === 'commandExecution' && !running) return commandOutputMedia(String(item.aggregatedOutput ?? ''));
  return [];
}

/** Every artifact a run of steps and commentary produced, for a folded work line. */
export function workArtifacts(items: TItem[], cap = 6): string[] {
  const paths: string[] = [];
  for (const item of items as any[]) {
    const found = item.type === 'agentMessage' ? extractArtifactPathsFromText(String(item.text ?? '')) : stepArtifacts(item, item.status === 'inProgress');
    for (const path of found) if (!paths.includes(path)) paths.push(path);
    if (paths.length >= cap) break;
  }
  return paths.slice(0, cap);
}

/** Media paths relative to the session folder (`out/shot.png`), resolved; prose only. */
function relativeMediaPaths(text: string, cwd: string | null): string[] {
  if (!cwd) return [];
  const found: string[] = [];
  for (const link of findLinks(withoutCode(text))) {
    if (link.kind !== 'path' || link.path.startsWith('/') || !isMediaPath(link.path)) continue;
    const resolved = resolveLocalPath(link.path, cwd);
    if (resolved && !found.includes(resolved)) found.push(resolved);
    if (found.length >= 3) break;
  }
  return found;
}

const ARTIFACT_GLYPH: Record<ArtifactKind, string> = {
  image: '▣',
  video: '▶',
  audio: '♪',
  model: '◇',
  file: '↧',
};

const ModelViewerElement = 'model-viewer' as any;

function ModelPreview({ src, name, fail }: { src: string; name: string; fail: () => void }) {
  const reducedMotion = useReducedMotion();
  const ref = useRef<HTMLElement | null>(null);
  const [ready, setReady] = useState(
    () => typeof customElements !== 'undefined' && !!customElements.get('model-viewer'),
  );

  useEffect(() => {
    let live = true;
    if (!ready) {
      void import('@google/model-viewer')
        .then(() => live && setReady(true))
        .catch(() => live && fail());
    }
    return () => {
      live = false;
    };
  }, [fail, ready]);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.addEventListener('error', fail);
    return () => node.removeEventListener('error', fail);
  }, [fail]);

  return (
    <div className="artifact__model" data-ready={ready || undefined}>
      <ModelViewerElement
        ref={ref}
        src={src}
        alt={`Interactive 3D model: ${name}`}
        camera-controls
        auto-rotate={!reducedMotion || undefined}
        interaction-prompt="auto"
        shadow-intensity="0.65"
        exposure="0.9"
      />
      {!ready && <span className="artifact__loading shimmer">preparing 3D viewer…</span>}
    </div>
  );
}

/**
 * A file the helm cannot preview inline. Media opens through the media route;
 * any other host file is not served (the route is media-only), so its card
 * copies the path instead of linking to a refusal.
 */
function FileCard({ filePath, failed, sourcePath }: { filePath: string; failed?: boolean; sourcePath?: string | null }) {
  const threadId = useContext(ArtifactThread);
  const { head, name } = artifactLabel(filePath, sourcePath);
  const kind = artifactKind(filePath);
  const body = (
    <>
      <span className="artifact-file__glyph">{ARTIFACT_GLYPH[kind]}</span>
      <span className="artifact-file__main">
        <span className="artifact-file__name">{name || 'artifact'}</span>
        <span className="artifact-file__path">
          {failed ? 'preview unavailable · ' : ''}{head || 'local artifact'}
        </span>
      </span>
    </>
  );
  if (kind === 'file' && !isServablePath(filePath)) {
    return (
      <button type="button" className="artifact-file" title={filePath} onClick={() => void copyText(sourcePath ?? filePath, 'Path copied')}>
        {body}
        <span className="artifact-file__open">copy path</span>
      </button>
    );
  }
  return (
    <a className="artifact-file" href={mediaUrl(filePath, threadId)} target="_blank" rel="noreferrer noopener" download={name} title={sourcePath ?? filePath}>
      {body}
      <span className="artifact-file__open">open ↗</span>
    </a>
  );
}

/**
 * One media file, inline. A file that is not there yet (a render still being
 * written) gets two quick retries; then a file card says so, with a retry.
 * `quiet` previews (a relative path guessed from prose) vanish instead.
 */
function ArtifactSurface({ filePath, active, sourcePath, quiet, size, previewPath }: {
  filePath: string; active?: boolean; sourcePath?: string | null; quiet?: boolean; size?: { width: number; height: number } | null;
  /** A lighter copy to draw inline (the transcript's own, for a heavy original); `filePath` still opens. */
  previewPath?: string | null;
}) {
  const threadId = useContext(ArtifactThread);
  const [wide, setWide] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => { setFailed(false); setAttempt(0); setRetrying(false); }, [filePath]);
  useEffect(() => {
    if (!retrying) return;
    const timer = setTimeout(() => { setAttempt(value => value + 1); setRetrying(false); }, 1000 * (attempt + 1));
    return () => clearTimeout(timer);
  }, [retrying, attempt]);
  const path = normalizeLocalPath(filePath);
  if (!path) return null;

  const kind = artifactKind(path);
  const { name } = artifactLabel(path, sourcePath);
  const src = mediaUrl(path, threadId) + (attempt ? '&previewAttempt=' + attempt : '');
  const shown = previewPath ? mediaUrl(previewPath, threadId) + (attempt ? '&previewAttempt=' + attempt : '') : src;
  // Content-addressed refs never appear later: no point retrying a miss.
  const fail = () => { if (attempt < 2 && !quiet && !isInlineMediaRef(path)) setRetrying(true); else setFailed(true); };
  if (kind === 'file') return quiet ? null : <FileCard filePath={path} sourcePath={sourcePath} />;
  if (failed) return quiet ? null : (
    <div className="artifact-failed">
      <FileCard filePath={path} sourcePath={sourcePath} failed />
      <button type="button" className="btn btn--ghost" onClick={() => { setFailed(false); setAttempt(0); setRetrying(true); }}>{tr('Retry preview')}</button>
    </div>
  );

  return (
    <div className="artifact" data-kind={kind} data-live={active || undefined}>
      <div className="artifact__head">
        <span className="artifact__glyph">{ARTIFACT_GLYPH[kind]}</span>
        <span className="artifact__kind">{kind === 'model' ? '3D model' : kind}</span>
        <span className="artifact__name" title={sourcePath ?? path}>{name}</span>
        <a href={src} target="_blank" rel="noreferrer noopener" download={name}>open ↗</a>
      </div>
      {kind === 'image' && (
        <button
          type="button"
          className="block media"
          data-wide={wide || undefined}
          aria-label={wide ? `Shrink ${name}` : `Expand ${name}`}
          onClick={() => setWide((value) => !value)}
        >
          {/* A known size reserves the picture's box before the bytes arrive: nothing below jumps. */}
          <img key={shown} src={shown} loading="lazy" decoding="async" alt={name} onError={fail} {...(size ? { width: size.width, height: size.height } : {})} />
        </button>
      )}
      {kind === 'video' && (
        <div className="block media">
          <video key={src} src={src + '#t=0.001'} controls playsInline preload="metadata" onError={fail} />
        </div>
      )}
      {kind === 'audio' && (
        <audio className="artifact__audio" src={src} controls preload="metadata" onError={fail} />
      )}
      {kind === 'model' && <ModelPreview src={src} name={name} fail={fail} />}
      {retrying && <span className="artifact__retrying" role="status">{tr('Loading ready media…')}</span>}
    </div>
  );
}

export function InlineArtifacts({ paths, active, quiet }: { paths: string[]; active?: boolean; quiet?: boolean }) {
  return (
    <div className="artifacts">
      {uniquePaths(paths).map((path) => (
        <ArtifactSurface key={path} filePath={path} active={active} quiet={quiet} />
      ))}
    </div>
  );
}

/** `imageView` carries a host-local path; the extension decides its viewer. */
function MediaView({ item, active }: { item: any; active: boolean }) {
  const cwd = useContext(ArtifactCwd);
  const raw = item.path ?? item.savedPath;
  // Codex keeps a relative path as the model wrote it; it names a file in the session folder.
  const path = normalizeLocalPath(raw) ?? (typeof raw === 'string' && raw && !raw.includes('://') ? resolveLocalPath(raw, cwd) : null);
  const size = Number(item.width) > 0 && Number(item.height) > 0 ? { width: Number(item.width), height: Number(item.height) } : null;
  return path ? (
    <div className="item" data-live={active || undefined}>
      <ArtifactSurface filePath={path} sourcePath={typeof item.sourcePath === 'string' ? item.sourcePath : null} active={active} size={size}
        previewPath={normalizeLocalPath(item.preview)} />
    </div>
  ) : (
    <MetaRow glyph="▣" label="artifact" target="invalid local path" active={active} />
  );
}

function ImageGenerationView({ item, active }: { item: any; active: boolean }) {
  const path = normalizeLocalPath(item.savedPath ?? item.path);
  if (path) return <MediaView item={{ path }} active={active} />;
  return (
    <MetaRow
      glyph="▣"
      label="image"
      target={String(item.failure?.message ?? labelOf(item.failure?.type) ?? item.status ?? 'generated')}
      active={active}
    />
  );
}

// -------------------------------------------------------------- dispatcher

/** The way into a message's actions without a long press or a right click. */
function MoreButton({ item, label }: { item: TItem; label: string }) {
  const openMenu = useItemMenu();
  return (
    <button type="button" className="more" aria-label={label} onClick={() => openMenu(item)}>
      <Dots size={16} />
    </button>
  );
}

function ItemBody({ item, active, stage, onResend }: Pick<ItemProps, 'item' | 'active' | 'stage' | 'onResend'>) {
  const it = item as any;
  switch (item.type) {
    case 'userMessage':
      return <UserMessage item={it} stage={stage} onResend={onResend} />;

    case 'agentMessage':
      return (
        <div className="item item--said" data-live={active || undefined}>
          <AgentMessage item={it} active={active} />
          {!active && String(it.text ?? '').trim() && <MoreButton item={item} label={tr('Message actions')} />}
        </div>
      );

    case 'plan':
      return (
        <div className="item" data-live={active || undefined}>
          <div className="metaline">
            <span className="metaline__glyph">☰</span>
            <span className="metaline__label">{tr('Plan')}</span>
          </div>
          <div className="prose prose--plan">
            <Md text={it.text ?? ''} />
          </div>
        </div>
      );

    case 'reasoning':
      return <Reasoning item={it} active={active} />;

    case 'commandExecution':
    case 'fileChange':
    case 'mcpToolCall':
    case 'dynamicToolCall':
      if (item.type === 'fileChange' && !(it.changes?.length)) return null;
      return <StepRow item={it} active={active} />;

    case 'webSearch':
      return (
        <div className="step" data-state={active ? 'running' : 'done'}>
          <div className="step__row">
            <span className="step__glyph" data-state={active ? 'running' : 'done'} aria-hidden>{active ? '' : '✓'}</span>
            <span className="step__label" title={it.query ?? ''}>{it.query ? `${tr(active ? 'Searching the web for' : 'Searched the web for')} “${oneLine(String(it.query), 80)}”` : tr(active ? 'Searching the web' : 'Searched the web')}</span>
          </div>
        </div>
      );

    case 'imageView':
      return <MediaView item={it} active={active} />;

    case 'imageGeneration':
      return <ImageGenerationView item={it} active={active} />;

    case 'collabAgentToolCall':
      return <MetaRow glyph="⧉" label="agent" target={labelOf(it.tool) ?? ''} active={active} />;

    case 'subAgentActivity':
      return <MetaRow glyph="⧉" label="agent" target={labelOf(it.kind) ?? ''} />;

    // A client-supplied tool result kept in history (codex 0.163).
    case 'functionCallOutput':
      return <MetaRow glyph="↩" label="tool output" target={String(it.name ?? '')} />;

    case 'contextCompaction':
      return <SysRow glyph="⌁" text="context compacted" />;

    case 'enteredReviewMode':
      return <SysRow glyph="⊙" text="review started" />;

    case 'exitedReviewMode':
      return <SysRow glyph="⊙" text="review finished" />;

    case 'sleep':
      return <SysRow glyph="◦" text="waiting" />;

    case 'tiller/term':
      return <LocalTerm item={it} />;

    case 'tiller/gen':
      return <GenItem item={it} />;

    case 'tiller/sys':
      return it.kind === 'interrupted' ? (
        <SysRow glyph="◼" text="stopped" />
      ) : it.kind === 'elided' ? (
        <SysRow glyph="⋯" text="earlier history not shown" />
      ) : it.kind === 'error' ? (
        <SysRow glyph="✕" text={String(it.text ?? 'ended on an error')} tone="bad" />
      ) : it.kind === 'notice' && String(it.text ?? '').trim() ? (
        // Claude Code's informational/model-refusal system notes (claude.ts).
        <SysRow glyph="ⓘ" text={String(it.text)} />
      ) : it.kind === 'note' && String(it.text ?? '').trim() ? (
        // A message from another session or channel (sessions.ts metaNote): not the owner speaking.
        <div className="note">
          <span className="note__label">⇄ {String(it.label ?? 'Note')}</span>
          <p className="note__body"><Linkified text={String(it.text)} /></p>
        </div>
      ) : null;

    default: {
      const artifacts = extractStructuredArtifactPaths(it);
      return artifacts.length > 0 ? (
        <div className="item" data-live={active || undefined}>
          <InlineArtifacts paths={artifacts} active={active} />
        </div>
      ) : (
        <MetaRow glyph="·" label={String(item.type)} />
      );
    }
  }
}

const STEP_TYPES = new Set([
  'reasoning', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'webSearch', 'imageView', 'imageGeneration', 'collabAgentToolCall',
  'subAgentActivity', 'tiller/term', 'tiller/gen',
]);

export const Item = memo(function Item({ item, active, instant, stage, onResend }: ItemProps) {
  useTranslation();
  const isUser = item.type === 'userMessage';
  const isStep = STEP_TYPES.has(item.type);
  const openMenu = useItemMenu();
  const { handlers } = useLongPress(() => openMenu(item));
  // An answer is for reading: a long press there selects text natively, and
  // its ⋯ opens the actions. Elsewhere a long press still opens them.
  const press = item.type === 'agentMessage' ? undefined : handlers;

  // Paged-in history must not ripple two hundred springs at once.
  if (instant) {
    return (
      <div className="entry" data-kind={isUser ? 'user' : undefined} data-step={isStep || undefined} {...press}>
        <ItemBody item={item} active={active} stage={stage} onResend={onResend} />
      </div>
    );
  }

  return (
    <motion.div
      className="entry"
      data-kind={isUser ? 'user' : undefined}
      data-step={isStep || undefined}
      // A user message leaves the thumb with a push; machine items surface.
      initial={false}
      animate={{ opacity: 1 }}
      transition={{ duration: 0 }}
      {...press}
    >
      <ItemBody item={item} active={active} stage={stage} onResend={onResend} />
    </motion.div>
  );
});
