import { tr } from '../lib/i18n';
import { subduedSession } from '../lib/sessionRecency';
import { VoiceSettings } from './VoiceSettings';
import { SessionNamingSettings } from './SessionNamingSettings';
import { InfraredControls } from './InfraredControls';
import { AcControls } from './AcControls';
import { TvControls } from './TvControls';
import { PersonalContextSettings } from './PersonalContextSettings';
import { VoiceHistory } from './VoiceHistory';
import { checkAllModels } from '../lib/modelChecks';
/**
 * Sheet contents: threads, models, approval mode, working directory.
 * All rise from the bottom edge; all rows are ≥44px touch targets.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  listPeers,
  modelCatalog,
  pingModel,
  readDirectory,
  reflectPresets,
  listCalls, prepareCall, attachCallThread, type CallRecord,
  type ReflectPreset,
  rpc,
  speechToText,
  sttModels,
  tuyaCommand,
  tuyaSnapshot,
  tuyaShadow,
  homeEvents,
  type ClaudeSession,
  type HermesDefault,
  type Peer,
  type PingResult,
  type TuyaDevice,
} from '../lib/client';
import {HomeDeviceState, subscribeHomeReports, type HomeFeed} from '../lib/homeDevices';
import { agoWords, deviceFace, houseSummary, listsAsDevice, roomGroups, type Face, type HouseLan } from '../lib/houseView';
import { ago, compact, homely, thousands } from '../lib/format';
import { SNAP } from '../lib/motion';
import { setEvidenceDefault, useEvidenceDefault, usePlainActivity, setPlainActivity } from '../lib/preferences';
import { useShowLaptopSessions, setShowLaptopSessions, useLanguage, setLanguage } from '../lib/preferences';
import { isScheduledThread, modeById, MODES, type DirEntry, type ModelChoice, type ProxyHealth, type ThreadSummary } from '../lib/protocol';
import { routeSubtitle, routeTitle } from '../lib/routeLabel';
import { disablePush, enablePush, pushState, type PushState } from '../lib/push';
import { checkWebUpdate } from '../lib/updates';
import { engineOf } from '../lib/engine';
import { pushBlurb, pushEnv } from '../lib/pwa';
import { useConfirm } from './ConfirmSheet';
import { reloadForUpdate } from './UpdateStrip';
import type { Effort, Helm } from '../lib/useHelm';
import type { SheetName } from './Composer';
import { Alert, ArrowDown, ArrowUp, Check, ChevronRight, Folder, Plus, Refresh, Stop, Up, Gear, Laptop, Terminal, Threads, Mic } from './Icons';

// ----------------------------------------------------------------- threads

/** One line of the last prompt — the row is a single ellipsised line. */
function oneLine(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/** What the session is doing, as a word: detached beats whatever the agent
    last reported; a newer helm's `agentStatus` beats the tmux `live.state`. */
function sessionStatus(session: Pick<ClaudeSession, 'detached' | 'agentStatus' | 'live' | 'waitingFor'>): string | null {
  if (session.detached) return 'detached';
  if (session.agentStatus) return session.agentStatus;
  // Blocked on the owner: say on what, when the helm knows.
  if (session.live?.state === 'waiting' && session.waitingFor) return `waiting · ${session.waitingFor}`;
  return session.live ? (session.live.state ?? session.live.kind) : null;
}

function SessionRow({
  session,
  helm,
  close,
}: {
  session: ClaudeSession;
  helm: Helm;
  close: () => void;
}) {
  const status = sessionStatus(session);
  const busy = (session.agentStatus ?? session.live?.state) === 'busy';
  const prompt = oneLine(session.lastPrompt);
  const wrapper = session.wrapper ?? session.live?.wrapper ?? null;
  const age = session.startedAt ? ago(session.startedAt) : '';
  return (
    <button
      type="button"
      className="row"
      data-current={session.id === helm.state.threadId || undefined}
      data-subdued={subduedSession(session.updatedAt, Date.now(), session.id === helm.state.threadId) || undefined}
      onClick={() => {
        void helm.openThread(session.id);
        close();
      }}
    >
      <span className="row__main">
        <span className="row__title">
          {(session.live || session.detached) && (
            <span
              className="livedot"
              data-busy={busy || undefined}
              aria-label="live session"
            />
          )}
          {session.agentName || session.title}
        </span>
        <span className="row__sub">
          {[status, age && `up ${age}`, prompt || session.sessionId.slice(0, 8)].filter(Boolean).join(' · ')}
        </span>
      </span>
      <span className="row__aside">
        {wrapper && <span className="row__chip">{wrapper}</span>}
        <span className="row__time">{ago(session.updatedAt)}</span>
      </span>
    </button>
  );
}

export function ThreadsSheet({ helm, close }: { helm: Helm; close: () => void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  const [page, setPage] = useState<'library' | 'remote' | 'devices' | 'calls' | 'settings' | 'models' | 'mode' | 'workdir'>('library');
  const [expanded, setExpanded] = useState(false);
  const preferLaptopSessions = useShowLaptopSessions();
  const showLaptopSessions = preferLaptopSessions && helm.capabilities.coding;
  const [filter, setFilter] = useState('');
  const [peers, setPeers] = useState<Peer[]>([]);
  // The inventory lives on the helm: pushed by newer servers (`tiller/sessions`),
  // fetched on demand otherwise, and kept while this sheet is closed.
  const { sessions, sessionsLoading, sessionsError: sessionError, refreshSessions } = helm;
  /** Thread whose action strip (rename/archive) is open. */
  const [acting, setActing] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const needle = filter.trim().toLowerCase();
  const threads = helm.threads.filter(t => (showLaptopSessions || engineOf(t.id) !== 'terminal') &&
    (!needle || t.title.toLowerCase().includes(needle)));
  // The Hermes scheduler's runs fold into one group: two jobs held a third of
  // the drawer and pushed real chats out of reach within a week.
  const chats = threads.filter((t) => !isScheduledThread(t));
  const scheduled = threads.filter(isScheduledThread);
  const [scheduledOpen, setScheduledOpen] = useState(false);

  useEffect(() => {
    listPeers().then(setPeers).catch(() => setPeers([]));
  }, []);
  useEffect(() => {
    // Opening the drawer re-reads only when no push has fed the list on this
    // connection; the helm clears the list itself when the preference is off.
    if (showLaptopSessions) void refreshSessions({ ifStale: true });
    else setPage(current => current === 'remote' ? 'library' : current);
  }, [showLaptopSessions, refreshSessions]);

  // Claude sessions on the host machine that aren't already drawer threads.
  // Live terminals remain visible; idle machine history is search-only.
  const known = useMemo(() => new Set(helm.threads.map((t) => t.id)), [helm.threads]);
  const visible = sessions
    .filter((s) => !known.has(s.id))
    .filter(
      (s) =>
        !needle ||
        s.title.toLowerCase().includes(needle) ||
        (s.cwd ?? '').toLowerCase().includes(needle),
    );
  const liveMachine = sessions.filter((s) => (s.live || s.detached) &&
    (!needle || (s.title + ' ' + (s.cwd ?? '')).toLowerCase().includes(needle)));
  const machine = needle ? visible.filter((s) => !s.live && !s.detached).slice(0, 25) : [];

  const rename = async (id: string) => {
    const name = draft.trim();
    setActing(null);
    if (!name) return;
    try {
      setActionError(null);
      await helm.renameThread(id, name);
    } catch (error) { setActionError((error as Error).message); }
  };

  const archive = async (id: string) => {
    setActing(null);
    try {
      setActionError(null);
      await helm.archiveThread(id);
    } catch (error) { setActionError((error as Error).message); }
  };

  const navigate = (sheet: SheetName) => setPage(sheet === 'threads' ? 'library' : sheet);
  const library = page === 'library';
  return (
    <div className="list drawer-content">
      {actionError && <p className="problem-line" role="alert">{actionError}</p>}
      {page !== 'library' && page !== 'remote' && <button type="button" className="row" onClick={() => setPage('library')}>‹ {tr('Conversations')}</button>}
      <nav className="drawer-navigation" aria-label="Navigation" hidden={page !== 'library' && page !== 'remote'}>
        <button type="button" className="row" onClick={() => { helm.newThread(); close(); }}><Plus />{tr("New chat")}</button>
        <button type="button" className="row" aria-current={library ? 'page' : undefined} onClick={() => setPage('library')}><Threads />{tr("Conversations")}</button>
        {showLaptopSessions && <button type="button" className="row" aria-current={page === 'remote' ? 'page' : undefined} onClick={() => setPage('remote')}><Terminal />{tr("Remote sessions")}</button>}
        {/* The fallback when live sessions misbehave: the laptop's own screen. */}
        {showLaptopSessions && <a className="row" href="/screen.html"><Laptop />{tr("Laptop screen")}</a>}
        {helm.capabilities.devices && <button type="button" className="row" aria-current={page === 'devices' ? 'page' : undefined} onClick={() => setPage('devices')}><Folder />{tr("Devices")}</button>}
        {helm.capabilities.calls && <button type="button" className="row" aria-current={page === 'calls' ? 'page' : undefined} onClick={() => setPage('calls')}><Mic />{tr("Call recordings")}</button>}
        <button type="button" className="row" aria-current={page === 'settings' ? 'page' : undefined} onClick={() => setPage('settings')}><Gear />{tr("Settings")}</button>
      </nav>
      {page === 'settings' && <SettingsSheet helm={helm} open={navigate} close={close} />}
      {page === 'models' && <ModelSheet helm={helm} close={() => setPage('settings')} />}
      {page === 'mode' && helm.capabilities.coding && <ModeSheet helm={helm} close={() => setPage('settings')} />}
      {page === 'workdir' && helm.capabilities.coding && <WorkdirSheet helm={helm} close={() => setPage('settings')} />}
      {page === 'devices' && helm.capabilities.devices && <DevicesSection />}
      {page === 'calls' && helm.capabilities.calls && <CallReflectionSection helm={helm} done={close} />}
      {(library || page === 'remote') && <>
      <h2 className="feature-title">{tr(library ? 'Conversations' : 'Remote sessions')}</h2>
      <input
        className="search"
        type="search"
        value={filter}
        placeholder={tr(library ? 'Search conversations' : 'Search laptop sessions')}
        aria-label={tr(library ? 'Search conversations' : 'Search laptop sessions')}
        onChange={(event) => setFilter(event.target.value)}
      />

      {peers.length > 0 && !needle && page === 'remote' && (
        <section className="list__group">
          <h3 className="list__label">Connected helms</h3>
          <ul className="list__items">
            {peers.map((peer) => (
              <li key={peer.url}>
                <a className="row row--peer" href={peer.url}>
                  <span className="row__glyph">⎈</span>
                  <span className="row__main">
                    <span className="row__title">{peer.name}</span>
                    <span className="row__sub">{peer.url.replace(/^https?:\/\//, '')}</span>
                  </span>
                  <span className="row__time">↗</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      {sessionsLoading && <p className="list__footnote" role="status">{tr("Refreshing laptop sessions…")}</p>}
      {sessionError && <div className="list__error" role="alert"><span>Couldn’t refresh laptop sessions. {sessionError}</span><button type="button" className="btn btn--ghost" disabled={sessionsLoading} onClick={() => void refreshSessions()}>{tr("Retry sessions")}</button></div>}
      {liveMachine.length > 0 && (
        <section className="list__group">
          <h3 className="list__label">Live on your laptop · {liveMachine.length}</h3>
          <ul className="list__items">
            {(expanded || needle || page === 'remote' ? liveMachine : liveMachine.slice(0, 3)).map((session) => (
              <li key={session.id}>
                <SessionRow session={session} helm={helm} close={close} />
              </li>
            ))}
          </ul>
          {library && !needle && liveMachine.length > 3 && <button type="button" className="row drawer-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer sessions' : 'Show all ' + liveMachine.length + ' live sessions'}</button>}
        </section>
      )}
      {page === 'remote' && !sessionsLoading && !sessionError && liveMachine.length === 0 && <p className="list__empty">No live laptop sessions. Search to find earlier sessions.</p>}
      {library && helm.threadsError && <div className="list__error" role="alert"><span>{helm.threadsError}</span><button type="button" className="btn btn--ghost" disabled={helm.threadsLoading} onClick={() => void helm.refreshThreads()}>{tr("Retry conversations")}</button></div>}
      {library && helm.threadsLoading && <p className="list__footnote" role="status">{tr("Refreshing conversations…")}</p>}
      {library && (chats.length === 0 && scheduled.length === 0 ? (
        <p className="list__empty" data-shimmer={!helm.threadsLoaded || undefined}>
          {helm.threadsLoading ? (
            <span className="shimmer">reading threads…</span>
          ) : needle ? (
            'No matches.'
          ) : (
            helm.threadsError ? 'Saved conversations will appear after reconnecting.' : 'No saved conversations yet.'
          )}
        </p>
      ) : (
        buckets(chats).map((bucket) => (
        <section className="list__group" key={bucket.name}>
          <h3 className="list__label">{bucket.name}</h3>
          <ul className="list__items">
          {bucket.items.map((thread) => threadRow(thread))}
          </ul>
        </section>
        ))
      ))}
      {library && scheduled.length > 0 && (
        <section className="list__group">
          <h3 className="list__label">{tr('Scheduled runs')} · {scheduled.length}</h3>
          {(scheduledOpen || needle) && <ul className="list__items">{scheduled.map((thread) => threadRow(thread))}</ul>}
          {!needle && <button type="button" className="row drawer-expand" aria-expanded={scheduledOpen} onClick={() => setScheduledOpen(!scheduledOpen)}>{tr(scheduledOpen ? 'Hide scheduled runs' : 'Show scheduled runs')}</button>}
        </section>
      )}
      {library && helm.olderThreadsAvailable && (
        <section className="list__group">
          {helm.olderThreadsError && <div className="list__error" role="alert"><span>{helm.olderThreadsError}</span></div>}
          <button type="button" className="row drawer-expand" disabled={helm.olderThreadsLoading} onClick={() => void helm.loadOlderThreads()}>
            {tr(helm.olderThreadsLoading ? 'Loading older conversations…' : 'Load older conversations')}
          </button>
        </section>
      )}

      {machine.length > 0 && (
        <section className="list__group">
          <h3 className="list__label">claude · this machine</h3>
          <ul className="list__items">
            {machine.map((session) => (
              <li key={session.id}>
                <SessionRow session={session} helm={helm} close={close} />
              </li>
            ))}
          </ul>
        </section>
      )}
      </>}
    </div>
  );

  /** One saved conversation: open on tap, rename/archive behind ⋯. */
  function threadRow(thread: ThreadSummary) {
    return (
      <motion.li
        key={thread.id}
        initial={false}
        animate={{ opacity: 1, y: 0 }}
        transition={{ ...SNAP, delay: 0 }}
      >
        <div className="rowwrap">
          <button
            type="button"
            className="row"
            data-current={thread.id === helm.state.threadId || undefined}
            data-subdued={subduedSession(thread.updatedAt, now, thread.id === helm.state.threadId) || undefined}
            onClick={() => {
              void helm.openThread(thread.id);
              close();
            }}
          >
            <span className="row__main">
              <span className="row__title">{thread.title || 'untitled'}</span>
            </span>
            <span className="row__time">{ago(thread.updatedAt)}</span>
          </button>
          <button
            type="button"
            className="rowdots"
            aria-label="Thread actions"
            aria-expanded={acting === thread.id}
            onClick={() => {
              setDraft(thread.title);
              setActing(acting === thread.id ? null : thread.id);
            }}
          >
            ⋯
          </button>
        </div>
        {acting === thread.id && (
          <div className="acts">
            {helm.capabilities.rename && <>
            <input
              className="acts__input"
              value={draft}
              autoFocus
              aria-label="Thread name"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void rename(thread.id);
                if (event.key === 'Escape') setActing(null);
              }}
            />
            <button type="button" className="btn" onClick={() => void rename(thread.id)}>
              rename
            </button>
            </>}
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => void archive(thread.id)}
            >
              archive
            </button>
          </div>
        )}
      </motion.li>
    );
  }
}

/** Recency buckets keep a long thread history scannable. */
function buckets<T extends { updatedAt: number }>(threads: T[]) {
  const now = Date.now() / 1000;
  const day = 86_400;
  return [
    { name: 'today', items: threads.filter((t) => now - t.updatedAt < day) },
    {
      name: 'this week',
      items: threads.filter((t) => now - t.updatedAt >= day && now - t.updatedAt < 7 * day),
    },
    { name: 'older', items: threads.filter((t) => now - t.updatedAt >= 7 * day) },
  ].filter((bucket) => bucket.items.length > 0);
}

// ------------------------------------------------------------------ models

const RECENT_KEY = 'tiller.recentModels';

function loadRecents(): ModelChoice[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
  } catch {
    return [];
  }
}

function pushRecent(choice: ModelChoice) {
  try {
    const rest = loadRecents().filter(
      (m) => !(m.id === choice.id && m.provider === choice.provider),
    );
    localStorage.setItem(RECENT_KEY, JSON.stringify([choice, ...rest].slice(0, 5)));
  } catch {
    /* private mode */
  }
}

export function ModelSheet({ helm, close }: { helm: Helm; close: () => void }) {
  const [models, setModels] = useState<ModelChoice[]>([]);
  const [proxy, setProxy] = useState<ProxyHealth | null>(null);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [suggested, setSuggested] = useState<ModelChoice | null>(null);
  const [browsingDirect, setBrowsingDirect] = useState(false);
  const [showSessions, setShowSessions] = useState(false);
  const [modelLimit, setModelLimit] = useState(60);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchStopping, setBatchStopping] = useState(false);
  const [batchTotal, setBatchTotal] = useState(0);
  const [batchResults, setBatchResults] = useState<Record<string, PingResult>>({});
  const [confirmBatch, batchConfirmation] = useConfirm();
  const batchControl = useRef({ stop: false, running: false, mounted: true });
  useEffect(() => {
    batchControl.current.mounted = true;
    return () => { batchControl.current.stop = true; batchControl.current.mounted = false; };
  }, []);

  useEffect(() => {
    modelCatalog()
      .then((catalog) => {
        setModels(catalog.models);
        setProxy(catalog.proxy);
        setSuggested(catalog.suggested);
      })
      .catch(() => setModels([]))
      .finally(() => setLoading(false));
  }, []);

  const pick = (choice: ModelChoice) => {
    // Re-picking the active route changes nothing, so it must not touch the
    // thread. Otherwise setModel() alone decides whether the new route needs a
    // fresh thread (routeNeedsFreshThread): a Codex→Codex model change keeps
    // the conversation and applies from the next turn.
    const same = current?.id === choice.id && (current?.provider ?? null) === (choice.provider ?? null);
    if (!same) {
      helm.setModel(choice);
      pushRecent(choice);
    }
    close();
  };

  // Agent routes stay visible; the four-figure proxy catalogue is opt-in.
  const needle = filter.trim().toLowerCase();
  const matches = (model: ModelChoice) =>
    !needle || [model.label, model.id, model.upstream ?? ''].some((value) => value.toLowerCase().includes(needle));
  const agentRoutes = models
    .filter((model) => model.provider === 'claude' || !model.provider)
    .filter(matches);
  const allDirect = models.filter(
    (model) => model.provider === 'hermes' && model.id !== 'hermes-agent',
  );
  const directMatches = allDirect
    .filter(matches)
    .sort((a, b) => Number(a.dry ?? false) - Number(b.dry ?? false))
    .slice(0, modelLimit);
  const showDirect = !!needle || browsingDirect;
  const startBatch = async () => {
    const control = batchControl.current;
    if (control.running) return;
    control.running = true;
    const confirmed = await confirmBatch({ title: 'Check every model?', body: `This sends ${allDirect.length} real model requests and uses provider quota. You can stop after the current request.`, action: 'Start checks' });
    if (!confirmed || !control.mounted) { control.running = false; return; }
    control.stop = false;
    const snapshot = [...new Map(allDirect.map(model => [model.id, model])).values()];
    setBatchResults({}); setBatchTotal(snapshot.length); setBatchRunning(true); setBatchStopping(false);
    try {
      await checkAllModels(snapshot,
        model => pingModel(model).catch(() => ({ ok: false, ms: null, error: tr('Check failed') })),
        () => control.stop,
        (model, result) => { if (control.mounted) setBatchResults(previous => ({ ...previous, [model.id]: result })); });
    } finally {
      control.running = false;
      if (control.mounted) { setBatchRunning(false); setBatchStopping(false); }
    }
  };

  const current = helm.model;
  const effective = models.find(model => model.id === current?.id && model.provider === current?.provider) ?? current ?? suggested;

  return (
    <div className="list">
      {batchConfirmation}
      {browsingDirect && <input
        className="search"
        type="search"
        value={filter}
        placeholder={tr('Search model or provider')}
        aria-label={tr('Search model or provider')}
        onChange={(event) => setFilter(event.target.value)}
      />}

      {loading && <p className="list__empty shimmer">{tr("loading models…")}</p>}
      {!loading && models.length === 0 && <p className="list__empty">{tr("No models available.")}</p>}

      {effective && (
        <section className="list__group">
          <h3 className="list__label">{tr('Selected model')}</h3>
          <div className="row row--static" data-current>
            <span className="row__main">
              <span className="row__title">{routeTitle(effective)}</span>
              <span className="row__sub">
                {routeSubtitle(effective)} · {tr(current ? 'selected' : 'helm default')}
              </span>
            </span>
            <Check size={13} />
          </div>
        </section>
      )}

      {suggested && effective?.id !== suggested.id && (
        <button type="button" className="row" onClick={() => pick(suggested)}>
          <span className="row__main"><span className="row__title">{routeTitle(suggested)}</span>
            <span className="row__sub">{tr('Use the recommended model for new chats')}</span></span>
        </button>
      )}
      {showDirect && proxy && (
        <p className="list__health" data-bad={!proxy.reachable || undefined}>
          <span className="list__health-dot" aria-hidden />
          {proxy.reachable
            ? `${tr('Proxy reachable')} · ${proxy.pools} ${tr('pools')} · ${tr('Model checks required')}`
            : tr('proxy unreachable')}
        </p>
      )}

      {agentRoutes.length > 0 && <button type="button" className="row" aria-expanded={showSessions} onClick={() => setShowSessions(value => !value)}>{tr('Coding agents')} · Claude / Codex</button>}
      {showSessions && agentRoutes.length > 0 && (
        <section className="list__group">
          <h3 className="list__label">{tr('Start new session')}</h3>
          <p className="list__empty">{tr('Claude Code and Codex use the configured ai CLI wrapper in a separate session.')}</p>
          <ul className="list__items">
            {agentRoutes.map((model) => {
              const selected = current?.id === model.id && current?.provider === model.provider;
              return (
                <li key={`${model.provider ?? 'codex'}:${model.id}`}>
                  <button
                    type="button"
                    className="row"
                    data-current={selected || undefined}
                    data-dry={model.dry || undefined}
                    onClick={() => pick(model)}
                  >
                    <span className="row__main">
                      <span className="row__title">{routeTitle(model)}</span>
                      <span className="row__sub">{routeSubtitle(model)}</span>
                    </span>
                    {selected && <Check size={13} />}
                  </button>
                  <ModelProbe model={model} />
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {!needle && !loading && (
        <button
          type="button"
          className="row"
          data-current={browsingDirect || undefined}
          onClick={() => setBrowsingDirect((value) => !value)}
        >
          <span className="row__main">
            <span className="row__title">
              {tr(browsingDirect ? 'Hide advanced models' : 'Advanced models')}
            </span>
            <span className="row__sub">
              {tr('Optional alternatives · availability varies')}
            </span>
          </span>
          <ChevronRight size={12} className="row__chev" />
        </button>
      )}

      {showDirect && allDirect.length > 0 && <div className="model-probe">
        <button type="button" disabled={batchRunning} onClick={() => void startBatch()}>
          {tr('Ping all models')} · {allDirect.length}
        </button>
        <small>{tr('Tests the full advanced catalogue, including hidden search results. Sends real requests and uses provider quota. One at a time; closing this sheet stops new checks.')}</small>
        {batchRunning && <button type="button" disabled={batchStopping} onClick={() => {
          batchControl.current.stop = true; setBatchStopping(true);
        }}>{tr(batchStopping ? 'Finishing current check…' : 'Stop checks')}</button>}
        {batchTotal > 0 && <span role="status" aria-live="polite">
          {Object.keys(batchResults).length}/{batchTotal} · {Object.values(batchResults).filter(r => r.ok === true).length} passed · {Object.values(batchResults).filter(r => r.ok !== true).length} failed or unverified
          {!batchRunning && Object.keys(batchResults).length < batchTotal ? ' · stopped' : ''}
        </span>}
      </div>}
      {showDirect && directMatches.length > 0 && (
        <section className="list__group">
          <h3 className="list__label">{tr('Advanced models')}</h3>
          <p className="list__empty">{tr('Checks send a small test message through Hermes with tools disabled.')}</p>
          <ul className="list__items">
            {directMatches.map((model) => {
              const selected = current?.id === model.id && current?.provider === model.provider;
              return (
                <li key={`${model.provider}:${model.id}`}>
                  <button
                    type="button"
                    className="row"
                    data-current={selected || undefined}
                    data-dry={model.dry || undefined}
                    onClick={() => pick(model)}
                  >
                    <span className="row__main">
                      <span className="row__title">{routeTitle(model)}</span>
                      <span className="row__sub">
                        {routeSubtitle(model)}{model.dry ? ' · no live keys' : ''}
                      </span>
                    </span>
                    {model.dry && <span className="row__dry">dry</span>}
                    {selected && <Check size={13} />}
                  </button>
                  <ModelProbe model={model} batchResult={batchResults[model.id]} batchRunning={batchRunning} />
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {showDirect && allDirect.filter(matches).length > directMatches.length && (
        <button type="button" className="row" onClick={() => setModelLimit(value => value + 60)}>
          {tr('Show more')} · {directMatches.length} / {allDirect.filter(matches).length}
        </button>
      )}
    </div>
  );
}

function ModelProbe({ model, batchResult, batchRunning = false }: { model: ModelChoice; batchResult?: PingResult; batchRunning?: boolean }) {
  const [localResult, setResult] = useState<PingResult | 'busy' | null>(null);
  useEffect(() => { setResult(null); }, [batchResult]);
  const result = localResult ?? batchResult ?? null;
  return <div className="model-probe">
    <button type="button" disabled={batchRunning || result === 'busy'} aria-label={tr('Check response') + ': ' + model.id}
      onClick={() => { setResult('busy'); void pingModel(model).then(setResult).catch(() => setResult({ ok: false, ms: null, error: tr('Check failed') })); }}>
      {result ? <PingBadge result={result} /> : tr('Check response')}
    </button>
    {result && result !== 'busy' && result.note && <small>{tr(result.note)}</small>}
    {result && result !== 'busy' && result.error && <span role="status">{result.error}</span>}
  </div>;
}

// -------------------------------------------------------------------- mode

export function ModeSheet({ helm, close }: { helm: Helm; close: () => void }) {
  return (
    <div className="list">
      <ul className="list__items">
        {MODES.map((mode) => {
          const selected = helm.modeId === mode.id;
          return (
            <motion.li
              key={mode.id}
              initial={false}
              animate={{ opacity: 1, y: 0 }}
              transition={{ ...SNAP, delay: 0 }}
            >
              <button
                type="button"
                className="row row--mode"
                data-current={selected || undefined}
                data-danger={mode.danger || undefined}
                onClick={() => {
                  helm.setMode(mode.id);
                  close();
                }}
              >
                <span className="row__glyph" data-mode={mode.id}>
                  {mode.glyph}
                </span>
                <span className="row__main">
                  <span className="row__title">{mode.label}</span>
                  <span className="row__sub">{mode.blurb}</span>
                </span>
                {selected && <Check size={14} />}
              </button>
            </motion.li>
          );
        })}
      </ul>
      <p className="list__footnote">{tr("applies from the next message")}</p>
    </div>
  );
}

// ----------------------------------------------------------------- workdir

export function WorkdirSheet({ helm, close }: { helm: Helm; close: () => void }) {
  const startAt = helm.state.cwd ?? helm.workdir ?? '/home';
  const [path, setPath] = useState(startAt);
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setEntries(null);
    setFailed(false);
    readDirectory(path)
      .then((list) => {
        if (!live) return;
        setEntries(
          list
            .filter((e) => e.isDirectory && !e.fileName.startsWith('.'))
            .sort((a, b) => a.fileName.localeCompare(b.fileName)),
        );
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [path]);

  const parent = path.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';
  const recents = helm.recentDirs().filter((dir) => dir !== path);

  return (
    <div className="list">
      <div className="cwd__current">
        <Folder size={13} />
        <span className="cwd__path">{homely(path, 3)}</span>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => {
            helm.setWorkdir(path);
            close();
          }}
        >
          use
        </button>
      </div>
      <p className="list__footnote list__footnote--tight">
        new threads start here; an open thread moves from its next message
      </p>

      <ul className="list__items">
        {path !== '/' && (
          <li>
            <button type="button" className="row row--dir" onClick={() => setPath(parent)}>
              <Up size={13} />
              <span className="row__main">
                <span className="row__title">..</span>
              </span>
            </button>
          </li>
        )}
        {failed && <p className="list__empty">can’t read this directory</p>}
        {entries === null && !failed && <p className="list__empty shimmer">reading…</p>}
        {entries?.map((entry) => (
          <li key={entry.fileName}>
            <button
              type="button"
              className="row row--dir"
              onClick={() => setPath(`${path.replace(/\/+$/, '')}/${entry.fileName}`)}
            >
              <Folder size={13} />
              <span className="row__main">
                <span className="row__title">{entry.fileName}</span>
              </span>
            </button>
          </li>
        ))}
        {entries?.length === 0 && <p className="list__empty">no subdirectories</p>}
      </ul>

      {recents.length > 0 && (
        <section className="list__group">
          <h3 className="list__label">{tr("recent")}</h3>
          <ul className="list__items">
            {recents.map((dir) => (
              <li key={dir}>
                <button type="button" className="row" onClick={() => setPath(dir)}>
                  <span className="row__main">
                    <span className="row__title">{homely(dir, 3)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- settings

const EFFORTS: { id: Effort; blurb: string }[] = [
  { id: 'low', blurb: 'fast, shallow' },
  { id: 'medium', blurb: 'the daily setting' },
  { id: 'high', blurb: 'thinks harder' },
  { id: 'xhigh', blurb: 'some upstreams reject it' },
];

type Inventory = {
  skills: { name: string; enabled: boolean; hint: string }[] | null;
  mcp: { name: string; status: string }[] | null;
  plugins: string[] | null;
  limits: { used: number; resetsAt: number | null } | null;
};

/** Best-effort reads — every section renders what its codex exposes. */
async function loadInventory(): Promise<Inventory> {
  const [skills, mcp, plugins, limits] = await Promise.all([
    rpc<any>('skills/list', { cwds: [] })
      .then((r) => {
        const entries = r?.data ?? [];
        const flat = entries.flatMap((e: any) => e?.skills ?? (e?.name ? [e] : []));
        const seen = new Set<string>();
        return flat
          .map((s: any) => ({
            name: String(s.name ?? '?'),
            enabled: s.enabled !== false,
            hint: String(s.shortDescription ?? s.description ?? '').slice(0, 80),
          }))
          // The scan covers several roots — one row per skill name.
          .filter((s: { name: string }) => !seen.has(s.name) && seen.add(s.name));
      })
      .catch(() => null),
    rpc<any>('mcpServerStatus/list', {})
      .then((r) => {
        const rows = r?.data ?? r?.servers ?? [];
        return rows.map((s: any) => ({
          name: String(s.name ?? s.server ?? '?'),
          status: String(
            (typeof s.status === 'string' ? s.status : s.status?.type) ?? 'unknown',
          ),
        }));
      })
      .catch(() => null),
    rpc<any>('plugin/list', {})
      .then((r) => {
        const markets = r?.marketplaces ?? [];
        const names = markets.flatMap(
          (m: any) => (m?.plugins ?? m?.entries ?? []).map((p: any) => String(p.name ?? p.id ?? '?')),
        );
        return names;
      })
      .catch(() => null),
    rpc<any>('account/rateLimits/read', {})
      .then((r) => {
        const w = r?.rateLimits?.primary ?? r?.rateLimits?.secondary;
        return w ? { used: w.usedPercent ?? 0, resetsAt: w.resetsAt ?? null } : null;
      })
      .catch(() => null),
  ]);
  return { skills, mcp, plugins, limits };
}

/** Round-trip badge for the active model — proof the route answers. */
function PingBadge({ result }: { result: PingResult | 'busy' | null }) {
  if (result === null) return null;
  if (result === 'busy') return <span className="ping shimmer">{tr('Checking…')}</span>;
  if (result.ok === true) {
    const slow = (result.ms ?? 0) > 5000;
    return (
      <span className="ping" data-tone={slow ? 'warn' : 'ok'}>
        ● {result.ms}ms
      </span>
    );
  }
  if (result.ok === false) {
    return (
      <span className="ping" data-tone="bad" title={result.error}>
        ● {tr('Check failed')}
      </span>
    );
  }
  return <span className="ping">{tr(result.note ?? 'Not checked')}</span>;
}

// ---------------------------------------------------------- call reflection

/**
 * Pick a call recording the phone already made (Samsung: Recordings/Call;
 * iPhone: Notes/Files), transcribe it on the helm, and open a fresh thread
 * that reflects on the conversation from every angle.
 */
function CallReflectionSection({ helm, done }: { helm: Helm; done: () => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stt, setStt] = useState<{ models: string[]; default: string } | null>(null);
  const [presets, setPresets] = useState<ReflectPreset[]>([]);
  const [history,setHistory]=useState<CallRecord[]>([]);
  const [allCalls, setAllCalls] = useState(false);
  const [contact,setContact]=useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [reflectModel, setReflectModel] = useState<{ model: string | null; provider: string | null }>({
    model: null,
    provider: null,
  });
  const [sttPick, setSttPick] = useState<string>(() => localStorage.getItem('tiller.sttModel') ?? '');
  const [presetPick, setPresetPick] = useState<string>(
    () => localStorage.getItem('tiller.reflectPreset') ?? 'full',
  );

  useEffect(() => {
    void listCalls().then(setHistory).catch(()=>setError('Call history could not be loaded.'));
    void sttModels().then(setStt).catch(() => {});
    void reflectPresets()
      .then((r) => {
        setPresets(r.presets);
        setReflectModel({ model: r.model, provider: r.provider });
      })
      .catch(() => setUnavailable(true));
  }, []);

  const reflect = async (file: File | null) => {
    if (!file || busy) return;
    setError(null);
    if (file.size > 29_000_000) {
      setError('Recording is over the 30MB transcription cap.');
      return;
    }
    setBusy(`transcribing ${file.name}…`);
    try {
      const transcript = await speechToText(file, file.name || 'call.m4a', sttPick || undefined);
      if (!transcript.trim()) throw new Error('The transcription came back empty.');
      setBusy('opening reflection…');
      const prepared=await prepareCall(transcript,file.name,contact,presetPick);
      // Reflection rides one exact configured proxy model. Missing configuration
      // is an error, never permission to substitute the composer's route.
      if (!reflectModel.model) throw new Error('No reflection model is configured on this helm.');
      const threadId=await helm.sendPinned(prepared.prompt, {
        model: prepared.model || reflectModel.model,
        provider: prepared.provider,
      });
      const attached=await attachCallThread(prepared.callId,threadId);
      if(!attached.ok)throw new Error('Analysis started, but its history link could not be saved.');
      done();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (unavailable) return null;
  return (
    <section className="list__group">
      <h3 className="list__label">{tr("call recordings")}</h3>
      <label className="acts">Contact (optional)<input className="acts__input" value={contact} maxLength={200} onChange={e=>setContact(e.target.value)} placeholder="Name for call history" /></label>
      <div className="panel">
        <input
          ref={fileRef}
          type="file"
          accept="audio/*"
          className="visually-hidden"
          aria-label="Pick a call recording"
          onChange={(event) => {
            void reflect(event.target.files?.[0] ?? null);
            event.target.value = '';
          }}
        />
        <div className="row row--static reflect-controls">
          <select
            aria-label="Transcription model"
            value={sttPick}
            onChange={(e) => {
              setSttPick(e.target.value);
              localStorage.setItem('tiller.sttModel', e.target.value);
            }}
          >
            <option value="">{stt ? `stt: ${stt.default}` : 'stt: default'}</option>
            {(stt?.models ?? []).map((m) => (
              <option key={m} value={m}>
                stt: {m}
              </option>
            ))}
          </select>
          <select
            aria-label="Reflection preset"
            value={presetPick}
            onChange={(e) => {
              setPresetPick(e.target.value);
              localStorage.setItem('tiller.reflectPreset', e.target.value);
            }}
          >
            {(presets.length ? presets : [{ id: 'full', label: 'full reflection', prompt: '' }]).map(
              (p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ),
            )}
          </select>
        </div>
        <button type="button" className="row" disabled={!!busy} onClick={() => fileRef.current?.click()}>
          <span className="row__main">
            <span className="row__title">{busy ? <span className="shimmer">{busy}</span> : tr('Analyze a call recording')}</span>
            <span className="row__sub">
              transcribed on the helm, reflected from every angle in a new thread
            </span>
          </span>
        </button>
      </div>
      {error && <p className="list__error" role="alert"><span><span aria-hidden>✕ </span>{error}</span></p>}
      <p className="list__footnote">
        Samsung keeps recordings in Internal storage · Recordings/Call; iPhone saves them to
        Notes/Files. Only upload recordings you are allowed to share. Audio is sent to the configured transcription provider; analysis and history belong to this workspace.
      </p>
      {history.length > 5 && <button type="button" className="row" onClick={() => setAllCalls(value => !value)}>{allCalls ? 'Show recent calls' : `All recordings · ${history.length}`}</button>}
      {history.length>0 && <ul className="list__items" aria-label="Call history">{(allCalls ? history : history.slice(0, 5)).map(row=><li key={row.id}><button className="row" type="button" disabled={!row.threadId} onClick={()=>{if(row.threadId){void helm.openThread(row.threadId);done();}}}><span className="row__main"><span className="row__title">{row.contact} · {row.file || row.preset}</span><span className="row__sub">{new Date(row.ts).toLocaleString()} · {row.threadId?'Open analysis':'Analysis not linked'}</span></span></button></li>)}</ul>}
    </section>
  );
}

export function SettingsSheet({ helm, open, close }: { helm: Helm; open: (sheet: SheetName) => void; close?: () => void }) {
  const [workspace,setWorkspace] = useState<{name:string;role:string} | null>(null);
  useEffect(()=>{let live=true;void fetch('/api/workspace').then(r=>r.ok?r.json():null).then(value=>{if(live&&value&&typeof value.name==='string')setWorkspace(value);}).catch(()=>{});return()=>{live=false;};},[]);
  const showLaptopSessions = useShowLaptopSessions();
  const plainActivity = usePlainActivity();
  const language = useLanguage();
  const [inv, setInv] = useState<Inventory | null>(null);
  const [ping, setPing] = useState<PingResult | 'busy' | null>(null);
  const [suggested, setSuggested] = useState<ModelChoice | null>(null);
  const [hermesDefault, setHermesDefaultState] = useState<HermesDefault | null>(null);
  const [resetting, setResetting] = useState(false);
  const codingRoute = helm.capabilities.coding && (helm.state.threadId ? !helm.state.threadId.startsWith('hermes-') : !!helm.model && helm.model.provider !== 'hermes');

  useEffect(() => {
    let live = true;
    if (codingRoute) void loadInventory().then((result) => live && setInv(result));
    return () => {
      live = false;
    };
  }, [codingRoute]);
  // Re-read when the helm's default route moves (a retry pin landing or being
  // cleared bumps the epoch after the cache is dropped).
  const catalogEpoch = helm.catalogEpoch;
  useEffect(() => {
    let live = true;
    void modelCatalog().then((catalog) => {
      if (!live) return;
      setSuggested(catalog.suggested);
      setHermesDefaultState(catalog.hermesDefault ?? null);
    });
    return () => {
      live = false;
    };
  }, [catalogEpoch]);
  const resetDefault = async () => {
    setResetting(true);
    try {
      await helm.resetHermesDefault();
    } finally {
      setResetting(false);
    }
  };

  // Completion checks are explicit: opening Settings must not spend tokens.
  const model = helm.model;
  const route = model ?? suggested;
  useEffect(() => {
    setPing(null);
  }, [model?.id, model?.provider]);

  const mode = modeById(helm.modeId);

  return (
    <div className="list">
      <section className="list__group">
        {workspace && <div className="panel"><h3 className="list__label">{workspace.name}</h3><p className="list__footnote">Your chats, memory, files and connected services stay in this workspace. Tiller features are shared; access depends on your workspace’s permissions.</p></div>}
        <label className="row">
          <span className="row__main">{tr('Language')}</span>
          <select aria-label={tr('Language')} value={language} onChange={event => setLanguage(event.target.value === 'ru' ? 'ru' : 'en')}>
            <option value="en">English</option><option value="ru">Русский</option>
          </select>
        </label>
        {helm.capabilities.coding && <button type="button" className="row" role="switch" aria-checked={showLaptopSessions} onClick={() => setShowLaptopSessions(!showLaptopSessions)}>
          <span className="row__main"><span className="row__title">{tr('Show laptop sessions')}</span><span className="row__sub">{tr('Show remote agents and terminals on this device')}</span></span>
          <span>{tr(showLaptopSessions ? 'On' : 'Off')}</span>
        </button>}
        {helm.capabilities.owner && helm.capabilities.coding && showLaptopSessions && <SessionNamingSettings />}
        <button type="button" className="row" role="switch" aria-checked={plainActivity} onClick={() => setPlainActivity(!plainActivity)}>
          <span className="row__main"><span className="row__title">{tr('Plain-language activity')}</span><span className="row__sub">{tr('Tool steps described in a few words by a small model; tap a step for the raw output')}</span></span>
          <span>{tr(plainActivity ? 'On' : 'Off')}</span>
        </button>
      </section>
      <section className="list__group">
        <h3 className="list__label">{tr('AI route & access')}</h3>
        <div className="panel">
          <button type="button" className="row" onClick={() => open('models')}>
            <span className="row__main">
              <span className="row__title">{route ? routeTitle(route) : tr('Loading active route…')}</span>
              <span className="row__sub">
                {route ? `${routeSubtitle(route)} · ${tr(model ? 'selected' : 'helm default')}` : ''}
              </span>
            </span>
            <PingBadge result={ping} />
            <ChevronRight size={12} className="row__chev" />
          </button>
          {codingRoute && <button type="button" className="row" onClick={() => open('mode')}>
            <span className="row__glyph" data-mode={mode.id}>
              {mode.glyph}
            </span>
            <span className="row__main">
              <span className="row__title">{tr('Access')} · {tr(mode.label)}</span>
              <span className="row__sub">{tr(mode.blurb)}</span>
            </span>
            <ChevronRight size={12} className="row__chev" />
          </button>}
        </div>
        {helm.capabilities.defaultModel && hermesDefault?.pinned && (
          <p className="list__footnote list__pinned">
            <span>{tr('Default route pinned after a retry')} · {hermesDefault.model}</span>
            <button type="button" className="list__footnote-act" disabled={resetting} onClick={() => void resetDefault()}>
              {tr('Reset to helm default')}
            </button>
          </p>
        )}
        {codingRoute && <><p className="list__footnote list__footnote--tight">{tr("Reasoning effort")}</p>
        <div className="seg" role="radiogroup" aria-label={tr("Reasoning effort")}>
          {EFFORTS.map((level) => (
            <button
              key={level.id}
              type="button"
              className="seg__opt"
              role="radio"
              aria-checked={helm.effort === level.id}
              data-on={helm.effort === level.id || undefined}
              onClick={() => helm.setEffort(level.id)}
            >
              {tr(level.id)}
            </button>
          ))}
        </div>
        <p className="list__footnote">
          {tr(EFFORTS.find((l) => l.id === helm.effort)?.blurb ?? '')} · {tr('applies from the next message')}
        </p>
        </>}
      </section>

      {helm.capabilities.dictation && <VoiceSettings />}
      <PersonalContextSettings />
      <VoiceHistory threadId={helm.state.threadId ?? null} />
      <details className="list__group">
        <summary className="row">{tr('Workspace access')}</summary>
        <p className="list__footnote">{tr('Granted access is not a provider health check. Connections may still require setup.')}</p>
        {([['uploads','Files and photos'],['generation','Media generation'],['speechOutput','Read aloud'],['dictation','Dictation'],['music','Music recognition'],['devices','Shared devices'],['notifications','Notifications'],['shell','Workspace shell']] as const).map(([key,label])=>
          <div className="row" key={key}><span className="row__main">{tr(label)}</span><span>{tr(helm.capabilities[key]?'Granted':'Not granted')}</span></div>)}
      </details>
      {helm.capabilities.calls && <CallReflectionSection helm={helm} done={() => close?.()} />}

      {helm.capabilities.notifications && <NotificationsSection />}
      {helm.capabilities.generation && <p className="list__footnote">Create media: /img uses GPT Image 2 through the v1 proxy; /video uses Seedance 2.5. Results stay in your workspace. Unavailable models report an error without switching models.</p>}
      {!helm.capabilities.owner && helm.capabilities.shell && <p className="list__footnote">Workspace coding: ask Hermes to write or run code, or send ! followed by a shell command. Files persist in your isolated /workspace. No network or access to another workspace, accounts, or credentials.</p>}


      <ConnectionAboutSection helm={helm} inventory={inv} />
    </div>
  );
}

// ------------------------------------------------------------- experience

function NotificationsSection() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const evidenceDefault = useEvidenceDefault();

  useEffect(() => {
    void pushState().then(setState);
  }, []);

  const toggle = async () => {
    setBusy(true);
    setPushError(null);
    try {
      setState(state === 'on' ? await disablePush() : await enablePush());
    } catch (err) {
      setPushError((err as Error).message || 'Push could not be changed.');
    } finally {
      setBusy(false);
    }
  };

  const blurb = pushBlurb(state, pushEnv());

  return (
    <section className="list__group">
      <h3 className="list__label">{tr("experience")}</h3>
      <div className="panel">
        <div className="row row--static">
          <span className="row__main">
            <span className="row__title">{tr('Motion & effects')}</span>
            <span className="row__sub">{tr("Ripples, transitions and effects follow the browser’s reduced-motion preference")}</span>
          </span>
        </div>
        <div className="row row--static">
          <span className="row__main">
            <span className="row__title">{tr("Work details")}</span>
            <span className="row__sub">
              Reasoning, tool details and terminal output start {evidenceDefault}
            </span>
          </span>
        </div>
        <div className="seg seg--in-panel" role="radiogroup" aria-label="Work details default">
          {(['collapsed', 'expanded'] as const).map((value) => (
            <button
              key={value}
              type="button"
              className="seg__opt"
              role="radio"
              aria-checked={evidenceDefault === value}
              data-on={evidenceDefault === value || undefined}
              onClick={() => setEvidenceDefault(value)}
            >
              {tr(value)}
            </button>
          ))}
        </div>
        <p className="panel__note">{tr("Running terminal output remains visible; every detail row can still be toggled.")}</p>
        <div className="row row--static">
          <span className="row__main">
            <span className="row__title">
              Push notifications · {state === 'on' ? 'on' : state === null ? '…' : 'off'}
            </span>
            <span className="row__sub" role={pushError ? 'alert' : undefined}>{pushError ?? blurb}</span>
          </span>
          {(state === 'on' || state === 'off') && (
            <button type="button" className="btn" disabled={busy} onClick={() => void toggle()}>
              {busy ? '…' : state === 'on' ? 'disable' : 'enable'}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function ConnectionAboutSection({ helm, inventory }: { helm: Helm; inventory: Inventory | null }) {
  const usage = helm.state.usage;
  const [update, setUpdate] = useState<'idle' | 'checking' | 'available' | 'current' | 'error'>('idle');
  const [confirm, confirmSheet] = useConfirm();
  const checking = useRef(false);
  const checkUpdates = async () => {
    if (checking.current) return;
    checking.current = true;
    setUpdate('checking');
    try {
      setUpdate(await checkWebUpdate(document.querySelector<HTMLMetaElement>('meta[name="tiller-build"]')?.content ?? null));
    } catch {
      setUpdate('error');
    } finally {
      checking.current = false;
    }
  };
  const updateMessage = {
    idle: 'Check for a newer version of Tiller',
    checking: 'Checking for updates…',
    available: 'An update is available. Reload when you are ready.',
    current: 'Tiller is up to date',
    error: 'Could not check for updates. Try again.',
  }[update];
  return (
    <section className="list__group">
      <h3 className="list__label">{tr('connection & about')}</h3>
      <div className="panel">
        <button type="button" className="row" disabled={update === 'checking'} onClick={() => void checkUpdates()}>
          <span className="row__main"><span className="row__title">{tr('Check for updates')}</span></span>
        </button>
        <p className="panel__note" role="status" aria-live="polite">{tr(updateMessage)}</p>
        {update === 'available' && <button type="button" className="row" onClick={async () => {
          if (await confirm({
            title: tr('Reload to update?'),
            body: tr('Unsent drafts will be lost. Running work continues on the server.'),
            action: tr('Reload'),
          })) reloadForUpdate();
        }}><span className="row__main">{tr('Reload to update')}</span></button>}
      </div>
      {confirmSheet}
      <div className="kv">
        <span className="kv__row">
          <span>{tr("context used")}</span>
          <b>
            {usage?.totalTokens != null && usage.contextWindow
              ? `${Math.round(((usage.totalTokens ?? 0) / usage.contextWindow) * 100)}% of ${compact(usage.contextWindow)}`
              : '—'}
          </b>
        </span>
        <span className="kv__row">
          <span>{tr("input · cached · output")}</span>
          <b>
            {usage?.inputTokens != null
              ? `${thousands(usage.inputTokens)} · ${thousands(usage.cachedInputTokens ?? 0)} · ${thousands(usage.outputTokens ?? 0)}`
              : '—'}
          </b>
        </span>
        {helm.capabilities.coding && <span className="kv__row">
          <span>{tr("account limit window")}</span>
          <b>
            {inventory === null
              ? '…'
              : inventory.limits
                ? `${Math.round(inventory.limits.used)}% used`
                : 'n/a'}
          </b>
        </span>}
        <span className="kv__row"><span>helm</span><b>{window.location.host}</b></span>
        {helm.capabilities.coding && <span className="kv__row">
          <span>{tr("skills · mcp · plugins")}</span>
          <b>{inventory === null ? '…' : `${inventory.skills?.length ?? 0} · ${inventory.mcp?.length ?? 0} · ${inventory.plugins?.length ?? 0}`}</b>
        </span>}
      </div>
      {helm.capabilities.shell && <p className="list__footnote">
        <code>!command</code> runs a threadless shell command. Typing during an agent turn steers it.
      </p>}
    </section>
  );
}

// ---------------------------------------------------------------- devices

type Failure = { code: string; stillOn: boolean; at: number };

/**
 * The house: a live line, one banner when the house needs you, devices by room, then climate, TV
 * and remotes. The rules live in lib/houseView.ts (shared with nothing but mirrored by the native
 * DeviceFace.kt): offline never reads as off, actuators only when controllable, a switch that does
 * not confirm says so on its own row.
 */
export function DevicesSection() {
  const [stale, setStale] = useState(true);
  const [devices, setDevices] = useState<TuyaDevice[] | null>(() => {
    try {
      const cached = JSON.parse(localStorage.getItem('tiller.devices.v1') ?? 'null');
      return Array.isArray(cached) && cached.every(d => typeof d?.id === 'string' && typeof d?.name === 'string') ? cached : null;
    } catch { return null; }
  });
  const [lan, setLan] = useState<HouseLan | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [slow, setSlow] = useState(false);
  const [failures, setFailures] = useState<Record<string, Failure>>({});
  const inFlight = useRef(false);
  const house = useRef(new HomeDeviceState(devices));
  const sync = () => {
    setDevices(house.current.devices);
    setBusy(new Set(house.current.pending.keys()));
    if (house.current.pending.size === 0 && house.current.devices) {
      try { localStorage.setItem('tiller.devices.v1', JSON.stringify(house.current.devices)); } catch {}
    }
  };

  const refresh = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRefreshing(true);
    try {
      const fresh = await tuyaSnapshot();
      house.current.snapshot(fresh); sync(); setError(null);
      setStale(fresh.stale === true);
      setLan(fresh.lan ?? null);
    }
    catch (err) { setStale(true); setError((err as Error).message); }
    finally { inFlight.current = false; setRefreshing(false); }
  };

  useEffect(() => {
    let closed = false;
    const ingest = (feed: HomeFeed) => { if (!closed) { house.current.ingest(feed); sync(); } };
    const rearm = async () => {
      if (document.hidden) return;
      try { ingest(await homeEvents(house.current.cursor)); }
      catch (error) { if (!closed) { setStale(true); setError((error as Error).message); } }
    };
    const unsubscribe = subscribeHomeReports(ingest);
    void refresh();
    void rearm();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 30000);
    const feedTimer = setInterval(() => void rearm(), 10000);
    document.addEventListener('visibilitychange', rearm);
    return () => { closed = true; clearInterval(timer); clearInterval(feedTimer); unsubscribe(); document.removeEventListener('visibilitychange', rearm); };
  }, []);

  // Placeholders only for the first seconds of the first read — never an endless grey list.
  useEffect(() => {
    if (devices !== null) return;
    const timer = setTimeout(() => setSlow(true), 4000);
    return () => clearTimeout(timer);
  }, [devices === null]);

  // A row's "didn't switch" stays six seconds.
  useEffect(() => {
    const ids = Object.keys(failures);
    if (!ids.length) return;
    const timer = setTimeout(() => setFailures((current) => {
      const next = { ...current };
      for (const id of ids) if (Date.now() - (next[id]?.at ?? 0) >= 6000) delete next[id];
      return next;
    }), 6000);
    return () => clearTimeout(timer);
  }, [failures]);

  const send = async (id: string, code: string, value: unknown) => {
    if (!house.current.begin(id, code, value)) return;
    const optimistic = house.current.pending.get(id)?.optimistic;
    setError(null); sync();
    setFailures(({ [id]: _, ...rest }) => rest);
    try {
      await tuyaCommand(id, code, value);
      if (optimistic) {
        let confirmed = false;
        for (let attempt = 0; attempt < 2 && !confirmed; attempt++) {
          if (attempt) await new Promise(resolve => setTimeout(resolve, 400));
          const shadow = await tuyaShadow(id);
          house.current.observe(id, shadow);
          confirmed = shadow[code] === value;
        }
        if (!confirmed) throw new Error('The switch did not confirm the change');
        setStale(false);
      } else await refresh();
    } catch (err) {
      setStale(true);
      // A switch that did not confirm is reported on its row; anything else on the house line.
      if (optimistic) setFailures((current) => ({ ...current, [id]: { code, stillOn: value !== true, at: Date.now() } }));
      else setError((err as Error).message);
    } finally {
      house.current.finish(id); sync();
    }
  };

  const now = Date.now();
  const rows = devices?.filter(listsAsDevice) ?? null;
  const faces = rows?.map((device) => deviceFace(device, { stale, lan, busy: busy.has(device.id), now })) ?? null;
  const summary = faces ? houseSummary(faces) : null;
  const rooms = faces ? roomGroups(faces) : [];

  const [words, dot] = refreshing && !faces ? ['reading the house…', 'ghost']
    : refreshing ? ['updating…', 'live']
      : !summary ? ['no answer yet', 'warn']
        : summary.devices === 0 ? ['no devices', 'ghost']
          : lan?.rekeyNeeded ? ['re-key needed', 'warn']
            : lan?.state === 'down' || summary.unreachable ? ["can't reach the house", 'warn']
              : stale ? ['last saved snapshot', 'warn']
                : lan?.state === 'degraded' ? [`partly live · ${summary.reachable}/${summary.devices}`, 'warn']
                  : [`live · ${summary.devices} devices${summary.on ? ` · ${summary.on} on` : ''}`, 'live'];
  const lastLive = lan?.lastOkAt ? agoWords(lan.lastOkAt, now) : null;

  const banner = !faces ? null
    : lan?.rekeyNeeded ? <HouseNote tone="warn" title="Smart Life devices were re-paired — re-key needed"
      detail={`Tiller can't read or switch them until it has the new local keys.${lastLive ? ` Last live reading ${lastLive}.` : ''}`} onRetry={() => void refresh()} />
      : lan?.state === 'down' || summary?.unreachable ? <HouseNote tone="warn" title={lan?.reasonText ?? "The house isn't answering"}
        detail={lastLive ? `Last live reading ${lastLive}. Rows show what each device last reported.` : 'Switches come back when the bridge reaches the devices again.'} onRetry={() => void refresh()} />
        : error ? <HouseNote tone="bad" title={error} onRetry={() => void refresh()} />
          : lan?.state === 'degraded' ? <HouseNote tone="quiet" title={lan.reasonText ?? "Part of the house isn't answering"} detail="The rows say which devices are live." />
            : null;

  return (
    <section className="list__group house" aria-label="Devices">
      <header className="house__status">
        <span className="house__dot" data-tone={dot} aria-hidden />
        <span className="house__words" role="status" aria-live="polite">{words}</span>
        <button type="button" className="house__refresh" aria-label="Refresh the house" disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? <span className="house__spin" aria-hidden /> : <Refresh />}
        </button>
      </header>
      {banner}
      {faces === null ? (
        !slow && !error ? (
          <div className="device-loading" role="status" aria-label="Reading devices">
            {[0, 1, 2, 3, 4].map(i => <div className="device-loading__row house-skeleton" key={i}><span className="loading-line" /><span className="loading-line" /></div>)}
          </div>
        ) : (
          <HouseNote tone={refreshing ? 'quiet' : 'warn'}
            title={refreshing ? 'Still waiting for the house…' : "The house hasn't answered"}
            detail={refreshing ? 'The home bridge is slow to answer. Tiller keeps asking; nothing is sent to any device.' : error ?? 'Tiller asks the home bridge when this page opens.'}
            onRetry={refreshing ? undefined : () => void refresh()} />
        )
      ) : faces.length === 0 ? (
        <p className="list__empty">No devices connected to this helm.</p>
      ) : (
        <div className="house__rooms">
          {rooms.map((group) => {
            const lit = group.faces.filter((face) => face.lit).length;
            return (
              <div className="house__room" key={group.room}>
                <h4 className="house__room-label"><span>{group.room}</span>{lit ? <span>{lit} on</span> : null}</h4>
                {group.faces.map((face) => (
                  <HouseRow key={face.id} face={face} busy={busy.has(face.id)} failure={failures[face.id]}
                    onSend={(code, value) => void send(face.id, code, value)} />
                ))}
              </div>
            );
          })}
        </div>
      )}
      <AcControls />
      <TvControls />
      <InfraredControls />
    </section>
  );
}

function HouseNote({ tone, title, detail, onRetry }: { tone: 'quiet' | 'warn' | 'bad'; title: string; detail?: string; onRetry?: () => void }) {
  return (
    <div className="house-note" data-tone={tone} role={tone === 'quiet' ? 'status' : 'alert'}>
      <span className="house-note__glyph" aria-hidden>{tone === 'quiet' ? <Refresh size={15} /> : <Alert size={15} />}</span>
      <span className="house-note__text">
        <span className="house-note__title">{title}</span>
        {detail && <span className="house-note__detail">{detail}</span>}
      </span>
      {onRetry && <button type="button" className="key" onClick={onRetry}>{tr('Retry')}</button>}
    </div>
  );
}

const curtainWord: Record<string, string> = { open: 'Open', stop: 'Stop', close: 'Close' };

/** One device: the whole row is a single switch; gangs, curtains and scenes get keys under the name. */
function HouseRow({ face, busy, failure, onSend }: { face: Face; busy: boolean; failure?: Failure; onSend: (code: string, value: unknown) => void }) {
  const control = face.control;
  const failed = failure ? `didn't switch · still ${failure.stillOn ? 'on' : 'off'}` : null;
  const note = failed ? null : face.was ?? face.insight;
  return (
    <div className="house-row" data-reach={face.reach} data-failed={failed ? '' : undefined} aria-busy={busy || undefined}>
      <span className="house-row__dot" data-lit={face.lit || undefined} data-tone={face.tone} aria-hidden />
      <span className="house-row__main">
        <span className="house-row__name">{face.name}</span>
        <span className="house-row__state" role={failed ? 'status' : undefined}>{failed ?? face.state}</span>
        {note && <span className="house-row__note">{note}</span>}
      </span>
      {control.type === 'switch' && (
        <button type="button" role="switch" aria-checked={control.on} aria-label={face.name} className="switch"
          data-busy={busy || undefined} disabled={busy} onClick={() => onSend(control.code, !control.on)}>
          <span className="switch__thumb" />
        </button>
      )}
      {control.type === 'scene' && (
        <button type="button" className="key" disabled={busy} onClick={() => onSend('switch_1', true)}>{busy ? '…' : 'run'}</button>
      )}
      {control.type === 'gangs' && (
        <div className="house-row__keys">
          {control.gangs.map((gang) => (
            <button key={gang.code} type="button" role="switch" aria-checked={gang.on} aria-label={`${face.name} ${gang.label}`}
              className="key" data-lit={gang.on || undefined} disabled={busy} onClick={() => onSend(gang.code, !gang.on)}>
              <span className="key__dot" aria-hidden />{gang.label}
            </button>
          ))}
        </div>
      )}
      {control.type === 'curtain' && (
        <div className="house-row__keys">
          {control.actions.map((action) => (
            <button key={action} type="button" className="key" disabled={busy} aria-label={`${face.name} ${action}`} onClick={() => onSend('control', action)}>
              {action === 'open' ? <ArrowUp size={15} /> : action === 'stop' ? <Stop size={13} /> : <ArrowDown size={15} />}
              {curtainWord[action] ?? action}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
