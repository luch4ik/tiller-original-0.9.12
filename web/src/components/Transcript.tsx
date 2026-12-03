import { tr } from '../lib/i18n';
/**
 * The scrolling machine transcript. Owns three behaviours that make long
 * sessions livable on a phone:
 *
 *  - windowing: only the tail of a huge thread is mounted; "earlier" pages
 *    the window back without losing scroll position;
 *  - pinning: follows the stream until the user scrolls up, then stays put
 *    and offers a "jump to live" pill counting what they've missed;
 *  - focus: while a turn runs, finished history recedes so the eye lands on
 *    the one thing codex is doing right now.
 */
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { listSuggestions, type Suggestion } from '../lib/client';
import { useShowLaptopSessions } from '../lib/preferences';
import { buzz, HAPTIC } from '../lib/haptics';
import { SNAP, POP } from '../lib/motion';
import { isScheduledThread, type TItem } from '../lib/protocol';
import type { Helm } from '../lib/useHelm';
import { useLongPress } from '../lib/useLongPress';
import { ArrowDown } from './Icons';
import { HelmMark } from './Icons';
import { ClarifyCard } from './ClarifyCard';
import { splitWork } from '../lib/workTimeline';
import { ApprovalDock } from './ApprovalDock';
import { deliveryStage, groupTurns, turnOutcome } from '../lib/turns';
import { formatWorkedTime } from '../lib/turnTiming';
import { engineName, engineOf } from '../lib/engine';
import { homely } from '../lib/format';
import { usableSuggestions } from '../lib/suggestions';
import { InlineArtifacts, Item, workArtifacts } from './Item';
import { ArtifactCwd, ArtifactThread, TurnMedia, turnMediaPaths } from '../lib/artifacts';
import { ItemBoundary } from './ItemBoundary';
import { PalGateButton } from './GateControl';
import { fallbackNarration } from '../lib/toolNarration';

function WorkLine({ items, activeItemId, working }: { items: TItem[]; activeItemId: string | null; working: boolean }) {
  const [open, setOpen] = useState(false);
  const tool = items.findLast(item => !['reasoning', 'agentMessage', 'plan'].includes(item.type));
  const summary = tool ? fallbackNarration(tool)[working && tool.id === activeItemId ? 'doing' : 'done'] : working ? 'Thinking' : items.length ? 'Thought through the response' : '';
  // Media the work produced (a screenshot a command saved, an image named in
  // commentary) stays in view while the steps themselves are folded away.
  const shown = useContext(TurnMedia);
  const media = useMemo(() => (open ? [] : workArtifacts(items).filter((path) => !shown.has(path))), [items, open, shown]);
  return <div className="workline">
    {items.length > 0 ? <button type="button" className="workline__toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}><span className="workline__summary">{summary}</span><span>{open ? 'Hide work' : 'Show work'}</span></button> : <div className="workline__empty" aria-hidden>{summary}</div>}
    {open && <div className="workline__items">{items.map(item => <ItemBoundary key={item.id} label={item.type}><Item item={item} active={working && item.id === activeItemId} instant /></ItemBoundary>)}</div>}
    {media.length > 0 && <ItemBoundary label="media"><InlineArtifacts paths={media} /></ItemBoundary>}
  </div>;
}

// ------------------------------------------------------------- suggestions

const BOOST_KEY = 'tiller.suggestBoost';

function recordBoost(text: string): void {
  try {
    const boosts = JSON.parse(localStorage.getItem(BOOST_KEY) ?? '{}');
    const key = text.toLowerCase().slice(0, 48);
    boosts[key] = (boosts[key] ?? 0) + 1;
    localStorage.setItem(BOOST_KEY, JSON.stringify(boosts));
  } catch {
    /* private mode */
  }
}

function SuggestionChip({
  suggestion,
  onSend,
  onEdit,
}: {
  suggestion: Suggestion;
  onSend: (text: string) => void;
  onEdit: (text: string) => void;
}) {
  const { handlers, wasLong } = useLongPress(() => onEdit(suggestion.text));
  return (
    <motion.button
      type="button"
      className="sugg"
      initial={false}
      animate={{ opacity: 1, y: 0 }}
      transition={SNAP}
      {...handlers}
      onClick={() => {
        if (wasLong()) return; // the long-press already handled this touch
        buzz(HAPTIC.send);
        recordBoost(suggestion.text);
        onSend(suggestion.text);
      }}
    >
      <span className="sugg__body">
        <span className="sugg__text">{suggestion.text}</span>
        <span className="sugg__detail">{suggestion.reason || tr('From your conversations')}</span>
      </span>
    </motion.button>
  );
}

const WINDOW = 60;
const PAGE = 200;

/** A row this tab typed: the optimistic `local-` echo (send or steer), or the
    server echo that has already swapped in over it (store.ts `localId`). */
function isOwnEcho(item: TItem): boolean {
  return item.id.startsWith('local-') || typeof item.localId === 'string';
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - since) / 1000);
  if (seconds < 3) return null;
  return <span className="working__time">{seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}</span>;
}

/**
 * Spinner and label, not a skeleton — the same affordance the Compose client
 * shows for this state (ChatScreen.kt OpeningThread).
 *
 * MOTION-RESEARCH.md cites Viget (n=136, mobile): skeleton screens produced the
 * LONGEST perceived wait, 2.82s against 2.41s for a spinner, and the worst task
 * times; skeletons only help returning users who already hold a mental model of
 * the layout, which a thread's contents are not. The two clients were showing
 * opposite answers for one state, and web was showing the one the project's own
 * research rejected.
 */
function OpeningThread() {
  return (
    <div className="opening" role="status" aria-live="polite">
      <span className="opening__spin" aria-hidden />
      <span className="opening__label">{tr("Opening thread…")}</span>
    </div>
  );
}

function Hero({ onPrefill, gates, helm }: { onPrefill: (text: string) => void; gates: boolean; helm: Helm }) {
  const showLaptopSessions = useShowLaptopSessions();
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [loading, setLoading] = useState(true);
  // Scheduled Hermes runs are not conversations the owner left off in.
  const recentChats = helm.threads.filter((thread) => !isScheduledThread(thread)).slice(0, 3);
  const starters = [
    { title: 'Help me plan something', prompt: 'Help me plan ', detail: 'Make a plan' },
    { title: 'Explain a topic', prompt: 'Help me understand ', detail: 'Learn something' },
    { title: 'Work through an idea', prompt: 'I would like to work through this idea: ', detail: 'Think it through' },
  ];

  useEffect(() => {
    let live = true;
    setSuggestions([]);
    setLoading(showLaptopSessions);
    if (!showLaptopSessions) return;
    void listSuggestions().then((list) => {
      if (!live) return;
      // Thread previews can be the assistant's greeting or a bare id; neither is a prompt.
      setSuggestions(usableSuggestions(list).slice(0, 3));
    }).catch(() => { /* Local starters remain usable when the helm is offline. */ })
      .finally(() => { if (live) setLoading(false); });
    return () => {
      live = false;
    };
  }, [showLaptopSessions]);

  return (
    <motion.div
      className="hero"
      initial={false}
      animate={{ opacity: 1, y: 0 }}
      transition={SNAP}
    >
      <p className="hero__sub">{tr("What would you like to do?")}</p>

      {recentChats.length > 0 && <div className="hero__suggs" aria-label="Recent conversations"><div className="hero__context">Recent conversations</div>{recentChats.map(thread => <button type="button" className="sugg sugg--starter" key={thread.id} onClick={() => void helm.openThread(thread.id)}><span className="sugg__body"><span className="sugg__text">{thread.title}</span><span className="sugg__detail">Open conversation</span></span></button>)}</div>}
      <div className="hero__suggs" aria-label={tr("Suggestions")}>
          <div className="hero__context"><span>{tr("For now")}</span>{loading && <span className="shimmer">{tr("Reading recent activity")}</span>}</div>
          {gates && <PalGateButton />}
          {suggestions.map((suggestion) => (
            <SuggestionChip
              key={suggestion.text}
              suggestion={suggestion}
              onSend={onPrefill}
              onEdit={onPrefill}
            />
          ))}
        {starters.slice(suggestions.length).map(action => <button type="button" className="sugg sugg--starter" key={action.title} onClick={() => onPrefill(tr(action.prompt))}>
          <span className="sugg__body"><span className="sugg__text">{tr(action.title)}</span>
            {loading ? <span className="loading-line" aria-hidden /> : <span className="sugg__detail">{tr(action.detail)}</span>}
          </span>
        </button>)}
      </div>

    </motion.div>
  );
}

const NOTICE_COPY: Record<string, { title: string; hint?: string }> = {
  context: { title: 'Context window is full', hint: 'Start a new thread to keep going.' },
  'rate-limit': { title: 'Usage limit reached', hint: 'The provider is throttling this account.' },
  auth: {
    title: 'Model provider refused auth',
    hint: 'This box has no ChatGPT login — use a proxy model.',
  },
  overloaded: { title: 'Provider overloaded', hint: 'Upstream is shedding load — try again shortly.' },
  'not-steerable': { title: 'Couldn’t steer that turn' },
  error: { title: 'Turn failed' },
};

/** "model · provider" for the reply footer; null hides it (e.g. hydrated history). */
/**
 * Where the reply's work happened and how long it took: "~/tiller · worked
 * 2 min". The model already sits in the top bar; the folder is what tells two
 * replies apart. null hides it (e.g. hydrated history).
 */
function footerFor(meta: { elapsedMs: number | null } | undefined, cwd: string | null): string | null {
  if (!meta) return null;
  const folder = cwd ? homely(cwd, 2) : null;
  const worked = meta.elapsedMs == null ? null : `worked ${formatWorkedTime(meta.elapsedMs)}`;
  return [folder, worked].filter(Boolean).join(' · ') || null;
}

export function Transcript({
  helm,
  onPickModel,
  onPrefill,
}: {
  helm: Helm;
  onPickModel?: () => void;
  onPrefill: (text: string) => void;
}) {
  const { state } = helm;
  const { items, runState, activeItemId, hydrating, notice, retrying, codexDown } = state;

  const scrollRef = useRef<HTMLDivElement>(null);
  /** One Set per turn while its imageView paths are unchanged, so streaming does not re-render every message. */
  const turnMedia = useRef(new Map<string, { key: string; set: ReadonlySet<string> }>());
  const mediaFor = (id: string, items: TItem[]): ReadonlySet<string> => {
    const paths = turnMediaPaths(items);
    const key = paths.join('\n');
    const known = turnMedia.current.get(id);
    if (known?.key === key) return known.set;
    const set = new Set(paths);
    turnMedia.current.set(id, { key, set });
    if (turnMedia.current.size > 400) turnMedia.current.delete(turnMedia.current.keys().next().value as string);
    return set;
  };
  const pinnedRef = useRef(true);
  const readingAnswerStart = useRef(false);
  const countRef = useRef(0);
  const [unseen, setUnseen] = useState(0);

  // ---- windowing ---------------------------------------------------------
  const [start, setStart] = useState(0);
  const anchorRef = useRef<{ height: number } | null>(null);
  /** Where the hydrated tail began — anything before it pages in silently. */
  const tailStartRef = useRef(0);

  // A fresh hydrate lands a whole history at once: open at the tail.
  const wasHydrating = useRef(false);
  useEffect(() => {
    if (wasHydrating.current && !hydrating) {
      const at = Math.max(0, items.length - WINDOW);
      setStart(at);
      tailStartRef.current = at;
      pinnedRef.current = true;
      readingAnswerStart.current = false;
      setUnseen(0);
    }
    wasHydrating.current = hydrating;
  }, [hydrating, items.length]);

  useEffect(() => {
    if (state.threadId === null) {
      setStart(0);
      tailStartRef.current = 0;
      pinnedRef.current = true;
      readingAnswerStart.current = false;
      setUnseen(0);
    }
  }, [state.threadId]);

  function showEarlier() {
    const node = scrollRef.current;
    if (node) anchorRef.current = { height: node.scrollHeight };
    setStart((s) => Math.max(0, s - PAGE));
  }

  // Keep the viewport steady when a page of history is prepended.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    const anchor = anchorRef.current;
    if (node && anchor) {
      node.scrollTop += node.scrollHeight - anchor.height;
      anchorRef.current = null;
    }
  }, [start]);

  // ---- pinning -----------------------------------------------------------
  // The user's own words (a send or a steer) always pull the viewport down to
  // them, even from deep in history; anything the machine adds while the
  // reader is scrolled up only counts towards the "new" pill.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const added = items.length > countRef.current ? items.slice(countRef.current) : [];
    countRef.current = items.length;
    if (added.some(isOwnEcho)) {
      readingAnswerStart.current = true;
      const turn = node.querySelector<HTMLElement>('.turn:last-child');
      if (turn) node.scrollTop += turn.getBoundingClientRect().top - node.getBoundingClientRect().top - 12;
      pinnedRef.current = false;
      setUnseen(0);
      return;
    }
    if (pinnedRef.current) {
      node.scrollTop = node.scrollHeight;
      setUnseen(0);
    } else if (added.length) {
      setUnseen((n) => n + added.length);
    }
  }, [items, retrying, notice]);

  function onScroll() {
    if (readingAnswerStart.current) return;
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    const pinned = distance < 90;
    if (pinned && !pinnedRef.current) setUnseen(0);
    pinnedRef.current = pinned;
  }

  function jumpToLive() {
    const node = scrollRef.current;
    if (!node) return;
    readingAnswerStart.current = false;
    pinnedRef.current = true;
    setUnseen(0);
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
  }

  // ---- render ------------------------------------------------------------
  // The engine a threadless first send will land on: the picked route, or the
  // helm's default (hermes) when nothing is picked.
  const pendingEngine = helm.model?.provider === 'claude' ? 'claude'
    : helm.model && helm.model.provider !== 'hermes' ? 'codex' : 'hermes';
  const visible = items.slice(start);
  const visibleAt = new Map(visible.map((item, index) => [item.id, index]));
  const approvals = state.approvals.filter(a => a.params.threadId === state.threadId);
  const clarifies = state.clarifies.filter(c => c.threadId === state.threadId && state.threadId != null);
  const groups = groupTurns(visible);
  if (!groups.length && (approvals.length || clarifies.length || runState === 'running')) {
    groups.push({ id: state.activeTurnId ?? 'pending', items: [] });
  }
  const working = runState === 'running';
  const showThinking = working && !activeItemId;
  const empty = items.length === 0 && !hydrating && !notice && !codexDown && !working && !approvals.length && !clarifies.length;

  // Keyed on the conversation, not the thread id: adopting the lazily started
  // id after the first send must not unmount the message that was just typed.
  const phase = hydrating ? 'skeleton' : empty ? 'hero' : `stream-${state.conversation}`;

  return (
    <div className="transcript" ref={scrollRef} onScroll={onScroll} onWheel={() => { readingAnswerStart.current = false; }} onTouchMove={() => { readingAnswerStart.current = false; }} onPointerDown={() => { readingAnswerStart.current = false; }}>
      <ArtifactThread.Provider value={state.threadId}>
      <ArtifactCwd.Provider value={state.cwd}>
      <div className="transcript__inner">
        <AnimatePresence initial={false}>
        {hydrating ? (
          <motion.div
            key={phase}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.1 } }}
          >
            <OpeningThread />
          </motion.div>
        ) : empty ? (
          <motion.div
            key={phase}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.1 } }}
          >
            <Hero onPrefill={onPrefill} gates={helm.capabilities.gates} helm={helm} />
          </motion.div>
        ) : (
          <motion.div
            key={phase}
            className="stream"
            data-working={working || undefined}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.1 } }}
          >
            {start > 0 && (
              <button type="button" className="earlier" onClick={showEarlier}>
                ↑ {start} earlier
              </button>
            )}

            {groups.map((group, groupIndex) => {
              const tail = groupIndex === groups.length - 1;
              const pending = approvals.filter(a => group.items.some(item => (a.params.turnId && item._turnId === a.params.turnId) || (a.params.itemId && item.id === a.params.itemId))
                || (tail && (!a.params.turnId || a.params.turnId === state.activeTurnId)));
              // Before the lazily started thread has an id, name the engine the
              // selected route will land on instead of defaulting to Codex.
              const agent = engineName(state.threadId ? engineOf(state.threadId) : pendingEngine);
              const lastTurn = group.items.at(-1)?._turnId;
              const footer = typeof lastTurn === 'string' ? footerFor(state.turnMeta[lastTurn], state.cwd) : null;
              const { work, answer } = splitWork(group.items);
              const outcome = pending.length ? 'waiting for you' : tail && working ? 'working' : turnOutcome(group);
              return <TurnMedia.Provider key={group.id} value={mediaFor(group.id, group.items)}><section className="turn">
                {group.user && <ItemBoundary label="Message"><Item item={group.user} active={false} instant stage={deliveryStage(group.user, state)} onResend={helm.resend} /></ItemBoundary>}
                {(group.items.length > 0 || tail && (working || pending.length > 0 || clarifies.length > 0)) && <div className="turn__agent">
                  <span className="turn__helm"><HelmMark /></span>
                  <div className="turn__surface">
                    <div className="turn__identity"><span>{agent}</span>{outcome && <span className="turn__status">· {outcome}</span>}</div>
                    <WorkLine items={work} activeItemId={activeItemId} working={tail && working} />
                    <div className="turn__answer">{answer.map(item => <ItemBoundary key={item.id} label={item.type}><Item item={item} active={item.id === activeItemId} instant={start + (visibleAt.get(item.id) ?? 0) < tailStartRef.current} /></ItemBoundary>)}</div>
                    <ApprovalDock approvals={pending} onDecide={helm.decide} deciding={helm.pendingDecisions} decisionErrors={helm.decisionErrors} />
                    {tail && helm.pendingClarify && <ClarifyCard clarify={helm.pendingClarify} waiting={clarifies.length} status={helm.clarifyStatus[helm.pendingClarify.id]} onAnswer={helm.answerClarify} />}
                    <footer className="turn__context">{footer || '\u00a0'}</footer>
                  </div>
                </div>}
              </section></TurnMedia.Provider>;
            })}

            {/* A turn can think for a long while before it emits anything —
                without this the screen just sits still. */}
            <AnimatePresence>
              {showThinking && groups.length === 0 && (
                <motion.div
                  className="working"
                  role="status"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, transition: { duration: 0.15 } }}
                  transition={SNAP}
                >
                  <span className="working__glyph" aria-hidden>
                    ∴
                  </span>
                  <span className="shimmer">thinking</span>
                  {state.turnStartedAt && <Elapsed since={state.turnStartedAt} />}
                </motion.div>
              )}
            </AnimatePresence>

            <AnimatePresence>
              {retrying && (
                <motion.div
                  className="sysrow"
                  data-tone="warn"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  transition={SNAP}
                >
                  <span className="sysrow__glyph">↻</span>
                  {/* The real upstream error — a 401 must read as a 401. */}
                  <span className="shimmer sysrow__msg">{retrying} — retrying</span>
                </motion.div>
              )}
            </AnimatePresence>

            {notice && (
              <motion.div
                className="notice"
                data-kind={notice.kind}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={SNAP}
              >
                <div className="notice__head">
                  {NOTICE_COPY[notice.kind]?.title ?? 'Problem'}
                  <button type="button" className="notice__x" onClick={helm.dismissNotice} aria-label="Dismiss">
                    ×
                  </button>
                </div>
                <div className="notice__body">{notice.message}</div>
                {notice.alternatives && notice.alternatives.length > 0 && (
                  <div className="notice__alts">
                    <span className="notice__alts-cap">Routes that passed a recent check:</span>
                    {notice.alternatives.map((alt) => (
                      <button
                        type="button"
                        className="notice__alt"
                        key={alt.model}
                        onClick={() => void helm.retryWith(alt)}
                      >
                        Retry with {alt.label}
                      </button>
                    ))}
                  </div>
                )}
                {NOTICE_COPY[notice.kind]?.hint && (
                  <div className="notice__hint">
                    {NOTICE_COPY[notice.kind].hint}
                    {notice.kind === 'context' && (
                      <button type="button" className="notice__act" onClick={helm.newThread}>
                        new thread
                      </button>
                    )}
                    {notice.kind === 'auth' && onPickModel && (
                      <button type="button" className="notice__act" onClick={onPickModel}>
                        pick model
                      </button>
                    )}
                  </div>
                )}
              </motion.div>
            )}

            {codexDown && (
              <div className="notice" data-kind="error">
                <div className="notice__head">Codex exited</div>
                <div className="notice__body">
                  The app-server process ended{codexDown.code != null ? ` (code ${codexDown.code})` : ''}.
                  Sending a message starts a fresh one.
                </div>
              </div>
            )}
          </motion.div>
        )}
        </AnimatePresence>
      </div>
      </ArtifactCwd.Provider>
      </ArtifactThread.Provider>

      <AnimatePresence>
        {!empty && !hydrating && unseen > 0 && (
          <motion.button
            type="button"
            className="jump"
            onClick={jumpToLive}
            initial={{ opacity: 0, y: 12, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.94 }}
            transition={POP}
          >
            <ArrowDown size={13} />
            {working && <span className="jump__pulse" aria-hidden />}
            {unseen} new
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}
