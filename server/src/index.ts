import { execFile, spawn } from 'node:child_process';
import { sendMediaBytes } from './mediaRange.js';
import { GATES, isGateRequest, openPalgate, resolveGate, type GateId } from './palgate.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { AppServer } from './appserver.js';
import { codexHistory } from './codexHistory.js';
import { backgroundHistory } from './backgroundHistory.js';
import { agentLaunch } from './agentLauncher.js';
import { spawnAgentSession, SpawnError } from './agentSpawn.js';
import { OwnedThreads } from './ownedThreads.js';
import { pingCodingModel } from './codingProbe.js';
import { InventoryMemo } from './inventoryMemo.js';
import { BIN as CLAUDE_BIN, ClaudeEngine } from './claude.js';
import {
  browseSessions,
  liveSessionRow,
  liveAgentName,
  retainBackgroundWatches,
  catchUpWatch,
  hasHandoff,
  hasWatch,
  headedTerminals,
  hydrateSession,
  liveSessionMap,
  onSessionListRefresh,
  sessionModel,
  sessionTail,
  interruptTerminal,
  releaseDirectSession,
  sendToTerminal,
  startSessionsWatcher,
  steerTerminal,
  stopWatch,
  terminalInfo,
  watchSession,
  wrapperOf,
  type LiveInfo,
  terminalInjectionText,
  noteTerminalEchoItem,
  type TerminalAttachment,
} from './sessions.js';
import { CallHistory } from './callHistory.js';
import { notificationPayload, pendingNotifications, ThreadDirectory } from './pushEvents.js';
import { EventReplay, type StoredEvent } from './eventReplay.js';
import { DigestStore, validateDigestInput, runDailyDigest, digestRequestKey } from './dailyDigest.js';
import { pingableAlternatives } from './modelFallback.js';
import { ClaudeQueue } from './claudeQueue.js';
import { HERMES_ENABLED, hermesDefaultModel, hermesDefaultPin, hermesEnvDefaultModel, pinHermesDefault, clearHermesDefaultPin, selectedHermesModel, HermesEngine, archiveHermesThread, unarchiveHermesThread, prepareHermesInput, hermesEchoContent, hermesInputText, pingHermesModel } from './hermes.js';
import { DeployGate } from './deployGate.js';
import { errorResponse, HttpError } from './httpError.js';
import { checkBackend } from './backendHealth.js';
import { TurnSubmissions } from './turnSubmissions.js';
import { TurnTiming } from './turnTiming.js';
import { Presence, presenceRoute, type StreamPresence } from './presence.js';
import { startHomeWatcher, type HomeEvent } from './homeWatcher.js';
import { contextTelemetry, rankDevices, rankSuggestions } from './contextRanking.js';
import { lanCommand, lanEnrichSnapshot, lanShadow } from './homeLan.js';
import { assertFreshHomeSnapshot } from './homeSnapshot.js';
import { homeIrRouter } from './homeIr.js';
import { homeAcRouter } from './homeAc.js';
import { tvRouter } from './tv.js';
import { modelLabel } from './modelLabel.js';
import {
  addSubscription,
  pushAll,
  removeSubscription,
  vapidPublicKey,
} from './push.js';
import { registerReminders } from './reminders.js';
import { cleanupStudioOutput, transcribe } from './studio.js';
import { ToolNarrator, narrationInputs } from './toolNarration.js';
import {workspaceImage,workspaceVideo,workspaceVideoPoll,GenerationError} from './workspaceGeneration.js';
import {VideoJobs} from './videoJobs.js';
import { proxiedImage, unfurlCached } from './unfurl.js';
import { desktopHasForegroundProcess, inspectDesktopSessions, windowForAgent } from './desktopSessions.js';
import { consumeEnrollment, enrollmentTokenMatches, mintSessionToken, SESSION_TTL_MS, SessionEpoch, verifyScopedToken, verifySessionToken } from './auth.js';
import { DesktopAdapter } from './desktopAdapter.js';
import { desktopModels } from './desktopWire.js';
import { embeddedModelError, MEDIA_TYPES } from './mediaPolicy.js';
import { isHermesMediaPath, hermesImagePath, readHermesMedia } from './hermesMedia.js';
import { externalizeInlineMedia, isInlineMediaPath, localPathFromUri, readInlineMedia } from './inlineMedia.js';
import { isolatedEndpoint, isolatedRpc, sharedHomeEndpoint, PRIVATE_STT_MODELS, privateSttModelAllowed } from './isolation.js';
import { UploadStore, uploadRetention } from './uploads.js';
import { clarifyInput, localClarifyAnswer } from './clarifyAttachments.js';
import { liveAnswerText, liveQuestions } from './liveQuestions.js';
import { recognizeMusic, recognizeOwnerMusic } from './music.js';
import { registerRealtime, voiceBridgeConfig, VoiceTickets } from './realtime.js';
import { LaptopScreen } from './screen.js';
import { WebSocket, WebSocketServer } from 'ws';
import { VoiceJournal } from './voiceJournal.js';
import { PersonalContextStore } from './personalContext.js';
import { contextHome } from './contextHome.js';
import { contextPrompt } from './contextPrompt.js';
import { registerPersonalContext } from './personalContextRoutes.js';
import { workspaceIdentity } from './workspace.js';
import { workspaceVoice } from './voiceWorkspace.js';
import { workspaceSpeech, SpeechError } from './workspaceSpeech.js';
import { workspaceCapabilities } from './capabilities.js';
import { isNativeApkPath } from './nativeFeed.js';
import { retainTerminalBackgroundWatches, terminalActivity, watchTerminalSession, watchTerminalPanes, terminalPanes, terminalThread, terminalSend, terminalInterrupt, terminalCapability, terminalStatus, terminalNamingContext } from './terminalSessions.js';
import { LaptopBridge, localThreadId, localMediaPath, localPromptId, displaySessionInventory, isLaptopSessionThread } from './laptopBridge.js';
import { deskInUse } from './deskPresence.js';
import { SessionNaming } from './sessionNaming.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AutomationStore, type ExecuteAutomation } from './automations.js';
import { automationInstructions, automationKey, registerAutomations } from './automationRoutes.js';
import { registerActionRoutes } from './actionRoutes.js';
import { registerSmartThings } from './smartthings.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const PORT = Number(process.env.TILLER_PORT ?? 4173);
const HOST = process.env.TILLER_HOST ?? '127.0.0.1';
const PRODUCTION = process.env.NODE_ENV === 'production';
const ISOLATED = process.env.TILLER_ISOLATED_CHAT === '1';

/**
 * Access token. Codex here runs with full disk access, so an unauthenticated
 * listener is remote code execution. We refuse to start without a token in
 * production and mint an ephemeral one in development.
 */
const TOKEN = process.env.TILLER_TOKEN ?? (PRODUCTION ? '' : randomBytes(16).toString('hex'));
if (!TOKEN) {
  console.error('Refusing to start: set TILLER_TOKEN when NODE_ENV=production.');
  process.exit(1);
}

/**
 * The local ai-proxy. Threads can target it per-thread via `modelProvider`,
 * which sidesteps ChatGPT quota entirely. Must match a `[model_providers.*]`
 * entry in ~/.codex/config.toml.
 */
const PROXY_URL = process.env.TILLER_PROXY_URL ?? 'http://127.0.0.1:9090';
const PROXY_PROVIDER = process.env.TILLER_PROXY_PROVIDER ?? 'farmproxy';

/**
 * The proxy's /v1/models walks every upstream pool — ~15s and ~1250 entries
 * against a 6s abort meant the whole farmproxy catalogue silently vanished
 * from the picker. Cache the list, serve stale while a refresh runs behind,
 * and only block a request when there's nothing cached at all.
 */
type ProxyModel = { id: string; owned_by?: string };
type ProxyModelSnapshot = { at: number; data: ProxyModel[] };

/** Human-facing engine route; Hermes is not an ai-proxy pool row. */
export function hermesRouteLabel(model: string | null): string {
  if (!model) return 'Hermes';
  // `tiller-proxy::oai/gpt-5.6-sol` → "gpt-5.6-sol": the route prefix and the pool namespace are plumbing, not a name.
  const name = modelLabel(model.replace(/^tiller-proxy::/, '').split('/').at(-1)?.replace(/glm[- ]?5\.3/i, 'GLM-5.3') || model);
  return /^hermes\b/i.test(name) ? name : `Hermes · ${name}`;
}

/** Human-facing Claude route. Keep the configured model visible instead of
 * collapsing every native OAuth session into the ambiguous "Claude Code". */
export function claudeRouteLabel(model: string | null): string {
  if (!model) return 'Claude';
  // `claude-fable-5-1[1m]`: the context-window tag and date stamps are plumbing, not a name.
  const leaf = (model.split('/').at(-1) || model).replace(/\[\w+\]$/, '').replace(/-\d{8}$/, '');
  const family = leaf.match(/(?:claude[-_ ])?(opus|sonnet|haiku|fable|mythos)[-_ ]?(\d+(?:[.-]\d+)?)/i);
  if (family) {
    const name = family[1][0].toUpperCase() + family[1].slice(1).toLowerCase();
    return `Claude · ${name} ${family[2].replace('-', '.')}`;
  }
  return /^claude\b/i.test(leaf) ? leaf : `Claude · ${leaf}`;
}

let proxyModels: ProxyModelSnapshot | null = null;
let proxyModelsRefresh: Promise<void> | null = null;
const PROXY_MODELS_TTL = 5 * 60_000;

/**
 * Validate a completed proxy catalogue before it is allowed to replace the
 * last known-good snapshot. A non-2xx response, a provider error object, or a
 * partially corrupt model row is a failed refresh rather than an empty pool.
 */
export async function proxyModelSnapshotFromResponse(
  response: globalThis.Response,
  at = Date.now(),
): Promise<ProxyModelSnapshot> {
  if (!response.ok) {
    throw new Error(`Proxy model catalogue returned HTTP ${response.status}.`);
  }

  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || !Array.isArray((body as { data?: unknown }).data)) {
    throw new TypeError('Proxy model catalogue did not contain a data array.');
  }

  const data = (body as { data: unknown[] }).data.map((entry, index): ProxyModel => {
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`Proxy model catalogue row ${index} was not an object.`);
    }
    const { id, owned_by: ownedBy } = entry as { id?: unknown; owned_by?: unknown };
    if (typeof id !== 'string' || id.trim() === '') {
      throw new TypeError(`Proxy model catalogue row ${index} had no model id.`);
    }
    if (ownedBy !== undefined && typeof ownedBy !== 'string') {
      throw new TypeError(`Proxy model catalogue row ${index} had an invalid owner.`);
    }
    return ownedBy === undefined ? { id } : { id, owned_by: ownedBy };
  });

  return { at, data };
}

function refreshProxyModels(): Promise<void> {
  proxyModelsRefresh ??= (async () => {
    try {
      const response = await fetch(`${PROXY_URL}/v1/models`, {
        signal: AbortSignal.timeout(30_000),
      });
      // Assignment happens only after status, JSON, and every row validate, so
      // a failed background refresh leaves the stale-but-good cache intact.
      proxyModels = await proxyModelSnapshotFromResponse(response);
    } finally {
      proxyModelsRefresh = null;
    }
  })();
  return proxyModelsRefresh;
}

/**
 * Sibling helms — other Tiller deployments (the VPS one, the laptop one) the
 * client offers to jump to. JSON: `[{"name":"vps","url":"https://…"}]`.
 */
const PEERS: { name: string; url: string }[] = (() => {
  try {
    const parsed = JSON.parse(process.env.TILLER_PEERS ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((p) => p?.name && p?.url) : [];
  } catch {
    return [];
  }
})();

const COOKIE = 'tiller_session';
/** How many events we retain for reconnecting clients to replay. */
const REPLAY_LIMIT = 500;

const codexLaunch = agentLaunch('codex', ['app-server']);
const codex = new AppServer(120_000, codexLaunch.command, codexLaunch.args);
codex.on('log', (line: string) => console.error(`[codex] ${line}`));

/**
 * The second engine. Claude Code threads are routed by their `claude-` id
 * prefix (or `engine: "claude"` on thread/start) and feed the same SSE hub,
 * so the client reducer treats both engines identically.
 */
const CLAUDE_ENABLED = process.env.TILLER_CLAUDE !== '0';
/**
 * Whether the coding-agent engines (Claude Code, Codex) are offered as routes.
 *
 * They stay fully functional when hidden — threads keep hydrating, the session
 * drawer keeps listing live terminals, the desktop transport keeps working —
 * only the catalogue stops advertising them, which is what every client reads
 * to build its model picker.
 */
const AGENT_ROUTES = process.env.TILLER_AGENT_ROUTES !== '0';
// Each thread's permission mode and cwd outlive a restart (see ClaudeEngine).
const claude = new ClaudeEngine(path.join(process.env.TILLER_STATE_DIR ?? '.', 'claude-threads.json'));
const laptop = !ISOLATED && process.env.TILLER_LAPTOP_URL
  ? new LaptopBridge(process.env.TILLER_LAPTOP_URL, process.env.TILLER_LAPTOP_SECRET || TOKEN) : null;
claude.on('log', (line: string) => console.error(`[claude] ${line}`));
/**
 * The laptop's own screen, the fallback when live sessions misbehave (screen.ts).
 * On the laptop it is served locally; a helm with a laptop bridge relays it.
 */
const screen = !ISOLATED && process.env.TILLER_SCREEN !== '0'
  ? new LaptopScreen({
    runtimeDir: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`,
    announce: () => {
      console.log('[screen] view opened');
      spawn('notify-send', ['-a', 'Tiller', 'Laptop screen is being viewed',
        'Someone signed in to Tiller is viewing this screen. It stops when they close it.'], { stdio: 'ignore' })
        .on('error', () => {});
    },
  })
  : null;
const screenTickets = new VoiceTickets();
function screenRoute(): 'local' | 'laptop' | null {
  if (screen?.available()) return 'local';
  return laptop ? 'laptop' : null;
}
const claudeQueue = new ClaudeQueue();
const queueDraining = new Set<string>();
/** Direct-PTY handoffs are exclusive with every operation that can create or
 * address a second writer for the same Claude transcript. */
const claudeTakeovers = new Set<string>();

/** Third engine: the hermes-agent home gateway — the default for plain chat. */
const hermes = new HermesEngine();

// ---------------------------------------------------------------- event hub

/** Event ids, the global replay window and the separate alert window (eventReplay.ts). */
const replay = new EventReplay({ limit: REPLAY_LIMIT });
/** Names and kinds of threads, so a notification can say which session it is (pushEvents.ts). */
const threadDirectory = new ThreadDirectory();
const notificationOptions = {
  thread: (threadId: string) => threadDirectory.get(threadId),
  sessionTurns: process.env.TILLER_NOTIFY_SESSION_TURNS !== '0',
};
type Subscriber = {
  /** The methods this stream asked for (`?only=`); null is everything. */
  only: Set<string> | null;
  /** A foreground client somebody is looking at. Background listeners
   * (`?only=`, `?bg=1`) — the Android away service among them — hold the
   * stream open precisely because nobody is, so they never count as presence. */
  present: boolean;
  /** Whether its client says the owner can see it (presence.ts). */
  presence: StreamPresence;
};
const subscribers = new Map<Response, Subscriber>();
/** Which reporting clients are in view: a hidden tab or an idle desktop is nobody watching. */
const presence = new Presence();
/** Unflushed bytes past which a stream is dropped: a client that stopped
 * reading must not make the helm buffer every event for it without bound. */
const SSE_BUFFER_LIMIT = 1024 * 1024;
function sseWrite(res: Response, frame: string): void {
  res.write(frame);
  if (res.writableLength > SSE_BUFFER_LIMIT) {
    console.error(`[events] dropped a stream ${res.writableLength} bytes behind; it reconnects with Last-Event-ID`);
    subscribers.delete(res);
    res.destroy();
  }
}
/** Away means no foreground client; see Subscriber.present. */
function userPresent(): boolean {
  for (const subscriber of subscribers.values()) if (subscriber.present && presence.watching(subscriber.presence)) return true;
  return false;
}
const activeTurns = new Set<string>();
/** threadId → last event time. A hung engine must not block deploys forever. */
const turnActivity = new Map<string, number>();
const turnTiming = new TurnTiming();
const STALE_TURN_MS = 30 * 60_000;
const staleWarned = new Set<string>();
function liveTurns(): { active: number; stale: number } {
  const now = Date.now();
  let stale = 0;
  for (const id of activeTurns) {
    if (now - (turnActivity.get(id) ?? now) > STALE_TURN_MS) {
      stale += 1;
      if (!staleWarned.has(id)) {
        staleWarned.add(id);
        console.error(`[deploy] turn on ${id} has been silent for 30 min; it no longer blocks deploys`);
      }
    }
  }
  return { active: activeTurns.size - stale, stale };
}
const deployGate = new DeployGate();

const desktop = new DesktopAdapter({
  auth: requireAuth,
  rpc: dispatchRpc,
  models: modelCatalogue,
  websocketAuth: (req) => {
    if (ISOLATED) return false;
    const session = presentedToken(req);
    if (session && sessionValid(session)) return true;
    const ticket = new URL(req.url ?? '/', 'http://localhost').searchParams.get('ticket');
    return Boolean(ticket && verifySessionToken(`${TOKEN}:desktop-ws`, ticket, Date.now(), sessionEpoch.current()));
  },
  websocketUrl: (req) => {
    const origin = process.env.TILLER_PUBLIC_URL ?? `${PRODUCTION ? 'https' : 'http'}://${req.headers.host}`;
    const url = new URL('/api/celsius/ws', origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    // The frozen desktop caches this discovery response for 25 minutes.
    // A shorter ticket lifetime breaks reconnect while that cache is valid.
    url.searchParams.set('ticket', mintSessionToken(`${TOKEN}:desktop-ws`, Date.now(), 25 * 60_000));
    return url.toString();
  },
});

/** In-process mirror of the SSE stream, for server-side waiters (the daily digest). */
const bus = new EventEmitter();
bus.setMaxListeners(64);
/** Item and thread payloads whose images exist only as base64 carry media paths instead (inlineMedia.ts). */
const MEDIA_BEARING = /^(?:item\/(?:started|updated|completed)|thread\/|turn\/completed$)/;
function broadcast(method: string, params: unknown, remote = false): void {
  if (MEDIA_BEARING.test(method)) params = externalizeInlineMedia(params);
  turnTiming.stamp(method, params);
  const threadId = (params as any)?.threadId;
  if (!remote && typeof threadId === 'string') {
    if (method === 'turn/completed') {
      activeTurns.delete(threadId);
      turnActivity.delete(threadId);
      staleWarned.delete(threadId);
    } else {
      if (method === 'turn/started') activeTurns.add(threadId);
      if (activeTurns.has(threadId)) turnActivity.set(threadId, Date.now());
    }
  }
  threadDirectory.observe(method, params);
  const { event, data } = replay.record(method, params);

  const frame = `id: ${event.seq}\ndata: ${data}\n\n`;
  for (const [res, subscriber] of subscribers) {
    if (!subscriber.only || subscriber.only.has(method)) sseWrite(res, frame);
  }
  desktop.notification(method, params);
  bus.emit('event', event);
  pushWorthy({ method, params });
}

/**
 * threadId → the model/provider behind its latest turn. Fed by the rpc route
 * (thread/start, per-turn model overrides) and stamped onto turn/completed so
 * every reply can carry an honest "model · provider" footer.
 */
const threadModels = new Map<string, { model: string | null; provider: string | null }>();
const ownedCodex = new OwnedThreads(path.join(process.env.TILLER_STATE_DIR ?? '.', 'owned-codex-threads.json'));
const CLAUDE_MODEL_LABEL = process.env.TILLER_CLAUDE_MODEL || 'claude-code';
/** threadId → the model its transcript actually names. The configured label
 * is only the fallback for a session that has not replied yet. */
const claudeModels = new Map<string, string>();
const claudeModelFor = (threadId: string): string => claudeModels.get(threadId) ?? CLAUDE_MODEL_LABEL;
/** Where a live Claude watch sends its rows: every client, and the thread's resident history. */
const claudeWatchEmit = claude.watchSink(broadcast);

function stampTurnModel(method: string, params: any): unknown {
  if (method !== 'turn/completed' || !params?.turn || typeof params?.threadId !== 'string') {
    return params;
  }
  const meta = params.threadId.startsWith('claude-')
    ? { model: claudeModelFor(params.threadId), provider: 'claude' }
    : threadModels.get(params.threadId);
  if (meta && params.turn.model == null) {
    params.turn.model = meta.model;
    params.turn.provider = meta.provider;
  }
  return params;
}

/** Codex names an API Tiller relies on before removing it; say so once in the journal. */
const codexDeprecations = new Set<string>();
codex.on('notification', ({ method, params }: { method: string; params: unknown }) => {
  if (method === 'deprecationNotice') {
    const summary = String((params as { summary?: unknown } | null)?.summary ?? '').slice(0, 300);
    if (summary && !codexDeprecations.has(summary)) {
      codexDeprecations.add(summary);
      console.error(`[codex] deprecation: ${summary}`);
    }
  }
  broadcast(method, stampTurnModel(method, params));
});
hermes.on('notification', ({ method, params }: { method: string; params: unknown }) =>
  broadcast(method, params), // the engine stamps model/provider itself
);
claude.on('notification', ({ method, params }: { method: string; params: any }) => {
  broadcast(method, stampTurnModel(method, params));
  if (method === 'turn/completed' && typeof params?.threadId === 'string') {
    void drainClaudeQueue(params.threadId);
  }
});

function emitClaudeQueue(threadId: string): void {
  broadcast('tiller/claudeQueue', { threadId, queued: claudeQueue.list(threadId) });
}

/** Take over a foreign session only after a fresh liveness check says it is free. */
async function drainClaudeQueue(
  threadId: string,
  liveOverride?: Awaited<ReturnType<typeof liveSessionMap>>,
): Promise<void> {
  if (deployGate.draining || queueDraining.has(threadId) || claudeTakeovers.has(threadId)) return;
  const queued = claudeQueue.list(threadId);
  if (!queued.length) return;
  queueDraining.add(threadId);
  try {
    if (claudeTakeovers.has(threadId)) return;
    const sessionId = threadId.slice('claude-'.length);
    const live = liveOverride ?? (await liveSessionMap(CLAUDE_BIN, true));
    if (live.has(sessionId) || claude.isRunning(threadId)) return;
    // A queue can be created by a background client that never opened the
    // transcript. Hydrate the resolved disk chain before the takeover so the
    // new in-memory turn does not hide the session's earlier history.
    if (!claude.hasThread(threadId)) {
      const disk = await hydrateSession(threadId, sessionId).catch(() => null);
      if (disk) claude.primeThread(threadId, { items: disk.items, cwd: disk.cwd, name: disk.title });
    }
    // Hydration can take long enough for another terminal to claim the session.
    // Recheck at the last possible point before starting a writer.
    if (
      claudeTakeovers.has(threadId) ||
      (await liveSessionMap(CLAUDE_BIN, true)).has(sessionId) ||
      claude.isRunning(threadId)
    ) return;
    // Cancellation can race with history hydration. Read the durable queue
    // again after the final liveness check so a cancelled row never starts.
    const row = claudeQueue.list(threadId)[0];
    if (!row) return;
    claude.startTurn(threadId, row.text, [], row.clientId);
    claudeQueue.remove(row.id, threadId);
    emitClaudeQueue(threadId);
  } catch (err) {
    console.error(`[claude queue] ${threadId}: ${(err as Error).message}`);
  } finally {
    queueDraining.delete(threadId);
  }
}

async function drainClaudeQueues(): Promise<void> {
  const threadIds = [...new Set(claudeQueue.list().map((row) => row.threadId))];
  if (!threadIds.length) return;
  const live = await liveSessionMap(CLAUDE_BIN, true);
  await Promise.all(threadIds.map((threadId) => drainClaudeQueue(threadId, live)));
}

/**
 * Engine events that deserve a notification (pushEvents.ts decides which):
 * approvals and questions always — a human is blocking the engine — turns
 * that finish only while nobody is present, and scheduled deliveries. Away is
 * client presence, not the raw stream count: the Android away service is
 * itself a stream, and counting it as "watching" silenced every away push.
 * `TILLER_NOTIFY_SESSION_TURNS=0` drops turn cards from watched laptop and
 * terminal sessions on every channel; prompts from them still notify.
 */
function pushWorthy({ method, params }: { method: string; params: any }): void {
  if (process.env.TILLER_NOTIFICATIONS === '0') return;
  const payload = notificationPayload(method, params, !userPresent(), notificationOptions);
  if (!payload) return;
  // At the laptop (panel lit, no Super+Escape blackout) its sessions are on screen: the phone stays quiet.
  if (laptop && isLaptopSessionThread(payload.threadId)) {
    void laptop.deskInUse().then((inUse) => { if (inUse !== true) void notifyAll(payload); });
    return;
  }
  void notifyAll(payload);
}
// Routed by broadcast so terminal tails and forwarded laptop sessions notify too.

// A crashed codex is a state the phone must be able to see — the next RPC
// respawns it, but until then the UI shows an honest "codex exited" banner.
codex.on('exit', (code: number | null) => {
  console.error(`[codex] exited: ${code}`);
  broadcast('tiller/codex/exited', { code });
});

// -------------------------------------------------------------------- auth

function readCookie(req: Pick<Request, 'headers'>, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Accepts the token from a session cookie or a bearer header — never the
 * query string. URLs leak (history, proxy logs, Referer); the onboarding
 * `?token=` link is consumed entirely client-side, exchanged for a cookie
 * via POST /api/session before any authenticated request is made.
 */
function presentedToken(req: Pick<Request, 'headers'>): string | null {
  const cookie = readCookie(req, COOKIE);
  if (cookie) return cookie;

  const auth = req.headers.authorization;
  return auth?.startsWith('Bearer ') ? auth.slice(7) : null;
}

/** Signature, expiry, and not issued before the revocation epoch. */
const sessionEpoch = new SessionEpoch(process.env.TILLER_STATE_DIR ?? '.');
function sessionValid(token: string): boolean {
  return verifySessionToken(TOKEN, token, Date.now(), sessionEpoch.current());
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = presentedToken(req);
  if (!token || !sessionValid(token)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

function requireGateAuth(req: Request, res: Response, next: NextFunction): void {
  const token = presentedToken(req);
  if (token && !ISOLATED && verifyScopedToken(TOKEN, token, 'home-gates')) { next(); return; }
  requireAuth(req, res, next);
}

function requireShadowAuth(req: Request, res: Response, next: NextFunction): void {
  const token = presentedToken(req);
  if (token && !ISOLATED && verifyScopedToken(TOKEN, token, 'home-shadow')) { next(); return; }
  requireAuth(req, res, next);
}

/** The deploy lane: a `deploy`-scoped credential only. A phone session cannot drain the helm. */
function requireDeployScope(req: Request, res: Response, next: NextFunction): void {
  const token = presentedToken(req);
  if (!token || !verifyScopedToken(TOKEN, token, 'deploy')) {
    res.status(401).json({ error: 'Deploy credential required' });
    return;
  }
  next();
}

/** Read-only deploy counts: either a session or the deploy credential. */
function requireDeployRead(req: Request, res: Response, next: NextFunction): void {
  const token = presentedToken(req);
  if (token && (sessionValid(token) || verifyScopedToken(TOKEN, token, 'deploy'))) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized' });
}

/**
 * CSRF backstop for cookie-authenticated browser writes. Bearer clients are
 * immune (a cross-site page cannot attach the header), so they are left alone;
 * a cookie request carrying an Origin from another site is refused even where
 * SameSite=Lax is not enforced (older WebViews).
 */
function sameOriginWrite(req: Request): boolean {
  if (req.headers.authorization || !req.headers.cookie) return true;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  let host: string;
  try { host = new URL(origin).host.toLowerCase(); } catch { return false; }
  const allowed = new Set<string>();
  const forwarded = req.headers['x-forwarded-host'];
  for (const value of [typeof forwarded === 'string' ? forwarded : undefined, req.headers.host]) {
    if (typeof value === 'string') allowed.add(value.split(',')[0].trim().toLowerCase());
  }
  if (process.env.TILLER_PUBLIC_URL) {
    try { allowed.add(new URL(process.env.TILLER_PUBLIC_URL).host.toLowerCase()); } catch { /* unset or odd */ }
  }
  return allowed.has(host);
}

// --------------------------------------------------------------------- app

export const app = express();
// Before the first route: the router is created with this setting. Express
// matched `/API/home/gates` to the owner's `/api/home/gates` route while the
// isolation allowlist compares exact paths, so a case variant walked past the
// private-workspace boundary as a "static" GET.
app.set('case sensitive routing', true);
app.disable('x-powered-by');
/**
 * Report-only for now: the browser enforces nothing, it only reports what an
 * enforced policy would block (to /api/csp-report, logged below), so the
 * policy can be tightened from evidence. It already admits what the client
 * needs: the voice capture AudioWorklet loads from a blob: URL, the fonts come
 * from Google, link cards show images from any https host, the 3D viewer may
 * compile WebAssembly and fetch decoders, and the voice socket is wss.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' blob: 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob:",
  "connect-src 'self' wss: https: blob: data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
  'report-uri /api/csp-report',
].join('; ');

app.use((req, res, next) => {
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (!req.path.startsWith('/api/')) res.setHeader('Content-Security-Policy-Report-Only', CONTENT_SECURITY_POLICY);
  if (PRODUCTION && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !sameOriginWrite(req)) {
    res.status(403).json({ error: 'Cross-site request refused.' });
    return;
  }
  next();
});

// Parsing a body costs memory and CPU before any route has looked at the
// caller, and an 8 MB JSON body was parsed for anyone who could reach the
// port. Only a presented, valid session gets the large limit. The voice
// receipt routes authenticate with a call token inside the body itself, so
// they keep room for a long call's transcript.
const sessionJson = express.json({ limit: '8mb' });
const voiceJson = express.json({ limit: '4mb' });
const anonymousJson = express.json({ limit: '64kb' });
const cspReportJson = express.json({ limit: '16kb', type: ['application/csp-report', 'application/reports+json', 'application/json'] });
app.use((req, res, next) => {
  if (req.path === '/api/csp-report') { cspReportJson(req, res, next); return; }
  const token = presentedToken(req);
  if (token && sessionValid(token)) sessionJson(req, res, next);
  else if (req.path.startsWith('/api/realtime/')) voiceJson(req, res, next);
  else anonymousJson(req, res, next);
});

/** One line per distinct violation, bounded: a report-only policy is evidence, not a log flood. */
const cspSeen = new Set<string>();
app.post('/api/csp-report', (req, res) => {
  const report = req.body?.['csp-report'] ?? (Array.isArray(req.body) ? req.body[0]?.body : undefined) ?? {};
  const directive = String(report['violated-directive'] ?? report.effectiveDirective ?? report['effective-directive'] ?? '?').slice(0, 80);
  const blocked = String(report['blocked-uri'] ?? report.blockedURL ?? '?').replace(/[?#].*$/, '').slice(0, 160);
  const key = `${directive} ${blocked}`;
  if (!cspSeen.has(key) && cspSeen.size < 200) {
    cspSeen.add(key);
    console.log(`[csp] report-only violation: ${key}`);
  }
  res.status(204).end();
});

// --------------------------------------------------------------- liveness

/** Per process: a client that sees it change knows the helm restarted. */
const BOOT_ID = randomUUID();
const BOOTED_AT = Date.now();
const VERSION = (() => {
  let version = '0.0.0';
  try { version = String(JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? version); } catch { /* unknown */ }
  try {
    const build = JSON.parse(readFileSync(path.join(ROOT, 'dist', 'version.json'), 'utf8')).buildId;
    if (typeof build === 'string' && build) return `${version}+${build.slice(0, 8)}`;
  } catch { /* no web build next to this server */ }
  return version;
})();

/**
 * Liveness without a credential, for systemd, the deploy script and uptime
 * probes. `/api/health` was not a route at all: it fell through to the web
 * app and answered 200 with index.html however broken the helm was.
 */
app.get('/healthz', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ ok: true, version: VERSION, bootId: BOOT_ID, uptimeS: Math.round((Date.now() - BOOTED_AT) / 1000) });
});

/** Readiness: can this helm do its main job (plain chat goes to the Hermes gateway)? */
let readiness: { at: number; url: string; value: Promise<Awaited<ReturnType<typeof checkBackend>>> } | null = null;
app.get('/readyz', async (_req, res) => {
  const gateway = (process.env.TILLER_HERMES_URL ?? 'https://hermes.example.invalid').replace(/\/$/, '') + '/health';
  // A probe every second must not become a gateway request every second.
  if (!readiness || readiness.url !== gateway || Date.now() - readiness.at > 5_000) {
    readiness = { at: Date.now(), url: gateway, value: checkBackend(HERMES_ENABLED ? gateway : undefined) };
  }
  const hermesHealth = await readiness.value;
  const ok = (!hermesHealth.configured || hermesHealth.reachable) && !deployGate.draining;
  res.status(ok ? 200 : 503).set('Cache-Control', 'no-store').json({
    ok, bootId: BOOT_ID, draining: deployGate.draining,
    hermes: { configured: hermesHealth.configured, reachable: hermesHealth.reachable },
  });
});
app.use((req, res, next) => {
  if (ISOLATED && !isolatedEndpoint(req.method, req.path, process.env.TILLER_ISOLATED_DEVICES === '1', process.env.TILLER_ISOLATED_GATES === '1')) {
    res.status(403).json({ error: 'This operation is not granted in this workspace.' });
    return;
  }
  next();
});

// The private runtime can reach only this narrow broker, never owner APIs.
// The store stays fail-closed on a corrupt records file, a missing key or an
// AAD mismatch; chat and voice must not go down with it.
const personalContext = (() => {
  try { return new PersonalContextStore(path.join(process.env.TILLER_STATE_DIR ?? '.', 'personal-context'), workspaceIdentity().id); }
  catch (error) { console.error(`[context] Personal context store unavailable; /api/context/* answer 503: ${(error as Error).message}`); return null; }
})();
if (personalContext) registerPersonalContext(app, requireAuth, personalContext);
else app.use('/api/context', requireAuth, (_req, res) => { res.set('Cache-Control', 'private, no-store').status(503).json({ error: 'Personal context unavailable' }); });
const automations = (() => {
  try {
    const stateDir = process.env.TILLER_STATE_DIR ?? '.';
    const store = new AutomationStore(path.join(stateDir, 'automations.json'), executeAutomation);
    // A phone's away listener hears `tiller/automations` and starts or stops location at once.
    registerAutomations(app, requireAuth, store, automationKey(stateDir), (deviceId, needs) => broadcast('tiller/automations', { deviceId, needs }));
    return store;
  } catch (error) { console.error('[automations] Store unavailable: ' + (error as Error).message); return null; }
})();
if (!automations) app.use('/api/automations', requireAuth, (_req, res) => { res.status(503).json({ error: 'Automations unavailable.' }); });
const voiceBridge = workspaceVoice(hermes);
const voiceJournal = new VoiceJournal(path.join(process.env.TILLER_STATE_DIR ?? '.', 'voice-history'));
const realtime = registerRealtime(app, requireAuth, undefined, undefined, {
  bind: threadId => deployGate.run(() => voiceBridge.bind(threadId)),
  turn: (threadId, text, onProgress) => deployGate.run(() => voiceBridge.turn(threadId, text, onProgress)),
  // Seeds the voice model with the thread's recent exchanges; files the call's direct answers afterwards.
  context: async threadId => [...await voiceBridge.context(threadId), ...voiceJournal.history(threadId).slice(0,3).reverse().flatMap(call => call.exchanges.map(e => ({role:e.role,content:e.text})))],
  capabilities: () => voiceBridge.capabilities(),
  note: (threadId, text) => deployGate.run(() => voiceBridge.note(threadId, text)),
}, voiceJournal, voiceBridgeConfig());
app.use((req, res, next) => {
  const endpoint = sharedHomeEndpoint(req.method, req.path);
  if (!ISOLATED || !endpoint) { next(); return; }
  requireAuth(req, res, () => {
    void (async () => {
      try {
        const upstream = await fetch('http://127.0.0.1:8663' + endpoint, {
          method: req.method, redirect: 'error', signal: AbortSignal.timeout(45_000),
          headers: { 'content-type': 'application/json' },
          ...(req.method === 'POST' ? { body: JSON.stringify(req.body) } : {}),
        });
        res.status(upstream.status).json(await upstream.json());
      } catch { res.status(502).json({ error: 'Shared home bridge unavailable. Check status before retrying a command.' }); }
    })();
  });
});

// Deployment only needs counts, never prompts or credentials. External tmux
// sessions are not children of Tiller and survive its service restart.
function deployStatus() {
  const turns = liveTurns();
  return {
    activeTurns: turns.active,
    staleTurns: turns.stale,
    approvals: codex.listApprovals().length + claude.listApprovals().length + hermes.listApprovals().length,
    clarifies: codex.listClarifies().length + claude.listClarifies().length + hermes.listClarifies().length,
    pending: deployGate.inFlight + queueDraining.size + claudeTakeovers.size,
    draining: deployGate.draining,
  };
}
app.get('/api/deploy/status', requireDeployRead, (_req, res) => res.json(deployStatus()));
// Atomic in the JS event loop: no request/queue can start between this check
// and acquiring the lease. This endpoint is used only by the deploy service.
app.post('/api/deploy/prepare', requireDeployScope, (_req, res) => {
  const s = deployStatus();
  if (!deployGate.prepare(Boolean(s.activeTurns || s.approvals || s.clarifies || s.pending))) {
    res.status(409).json({ error: 'Deployment deferred: active work', ...s });
    return;
  }
  res.json({ ...deployStatus(), ready: true });
});

// Brute-force brake on the token exchange: sliding window over failed
// attempts, per source IP. Behind the reverse tunnel every remote request
// shares one IP, so remotely this is a global brake — intended: onboarding
// happens once per device, and devices that already hold a cookie or bearer
// token never touch this route.
const SESSION_FAIL_WINDOW_MS = 15 * 60 * 1000;
const SESSION_FAIL_LIMIT = 10;
const sessionFailures = new Map<string, number[]>();

function sessionFailuresFor(ip: string): number[] {
  const now = Date.now();
  const recent = (sessionFailures.get(ip) ?? []).filter((t) => now - t < SESSION_FAIL_WINDOW_MS);
  if (recent.length) sessionFailures.set(ip, recent);
  else sessionFailures.delete(ip);
  return recent;
}

/**
 * The pairing secret a new device exchanges once for a session. It used to
 * fall back to TILLER_TOKEN — the key that signs every session — so the
 * onboarding link was the signing key itself, pasted into chats and browser
 * history. That fallback is now development-only: an explicit TILLER_DEV=1,
 * NODE_ENV=test, or a dev helm whose key is the ephemeral one minted above.
 */
function enrollmentSecret(): string | null {
  if (process.env.TILLER_ENROLLMENT_TOKEN) return process.env.TILLER_ENROLLMENT_TOKEN;
  const development = process.env.TILLER_DEV === '1' || process.env.NODE_ENV === 'test' || !process.env.TILLER_TOKEN;
  return development ? TOKEN : null;
}
const ENROLLMENT_UNSET = 'TILLER_ENROLLMENT_TOKEN is not set, so no device can pair. The session-signing key (TILLER_TOKEN) is never accepted as a pairing token outside development (TILLER_DEV=1).';

function setSessionCookie(res: Response, sessionToken: string): void {
  res.cookie(COOKIE, sessionToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: PRODUCTION,
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

app.post('/api/session', (req, res) => {
  const ip = req.ip ?? 'unknown';
  if (sessionFailuresFor(ip).length >= SESSION_FAIL_LIMIT) {
    res.status(429).json({ error: 'Too many attempts — wait a few minutes.' });
    return;
  }
  const secret = enrollmentSecret();
  if (!secret) {
    console.error(`[auth] pairing refused: ${ENROLLMENT_UNSET}`);
    res.status(503).json({ error: 'Pairing is not configured on this helm.', code: 'enrollment_unconfigured', retryable: false });
    return;
  }
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  if (!enrollmentTokenMatches(secret, token)) {
    sessionFailures.set(ip, [...sessionFailuresFor(ip), Date.now()]);
    res.status(401).json({ error: 'That token was not recognised.' });
    return;
  }
  try {
    if (!consumeEnrollment(process.env.TILLER_STATE_DIR ?? '.', TOKEN, token)) {
      res.status(401).json({ error: 'This onboarding token has already been used. Obtain a new pairing token.' });
      return;
    }
  } catch {
    res.status(503).json({ error: 'Could not persist the one-time exchange. No session was issued.' });
    return;
  }
  const sessionToken = mintSessionToken(TOKEN);
  setSessionCookie(res, sessionToken);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, sessionToken });
});

/**
 * Roll a still-valid session forward by another 30 days. Pairing is single
 * use, so without this a device that kept working daily was still signed out
 * on day 30 and needed a new pairing token. Cookie clients get the cookie,
 * bearer clients (the native app) store the returned token; the old one stays
 * valid until its own expiry or the revocation epoch.
 */
app.post('/api/session/refresh', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = presentedToken(req);
  if (!token || !sessionValid(token)) {
    res.status(401).json({ error: 'Unauthorized', code: 'unauthorized', retryable: false });
    return;
  }
  const now = Date.now();
  const fresh = mintSessionToken(TOKEN, now);
  setSessionCookie(res, fresh);
  res.json({ token: fresh, expiresAt: now + SESSION_TTL_MS });
});

app.get('/api/session', (req, res) => {
  const token = presentedToken(req);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ authenticated: Boolean(token && sessionValid(token)) });
});

app.get('/api/capabilities', requireAuth, (_req, res) => {
  res.set('Cache-Control', 'no-store').json(workspaceCapabilities());
});
app.get('/api/workspace', requireAuth, (_req, res) => {
  res.set('Cache-Control', 'no-store').json(workspaceIdentity());
});

/** Hermes-gateway calls in the same dialect; undefined = not ours. */
export function isHermesThreadStart(method: string, params: any): boolean {
  if (method !== 'thread/start') return false;
  return params?.engine === 'hermes' || (
    params?.engine == null && params?.model == null && params?.modelProvider == null
  );
}

export function requireHermesGateway(enabled: boolean): void {
  if (!enabled) throw new HttpError(503, 'unavailable', false, 'No hermes gateway key on this helm.');
}

/** Every physical actuation leaves an audit line; the gate id comes from the fixed table only. */
async function openGate(gate: GateId, via: string): Promise<{ status: string; gate: GateId }> {
  console.log(`[gate] open ${gate} (${GATES[gate].label}) via ${via}`);
  return openPalgate(gate);
}

async function hermesRpc(method: string, params: any): Promise<unknown | undefined> {
  // Legacy dialect, kept so installed clients keep working; new clients call
  // POST /api/home/gate/open with an explicit gate and confirm flag.
  if (method === 'home/gate/open') {
    // Same contract as the route: physical actuation needs an explicit confirm.
    if (params?.confirm !== true) throw new HttpError(400, 'invalid', false, 'Gate open needs { gate, confirm: true }.');
    return openGate(resolveGate(isGateRequest(params?.gate) ? params.gate : 'btzet'), 'rpc');
  }
  const threadId = params?.threadId;
  // Hermes conversations page by page ("load more"): the cursor is the one the
  // previous page returned, and a failed read says so instead of listing nothing.
  if (method === 'thread/list' && params?.engine === 'hermes') {
    requireHermesGateway(HERMES_ENABLED);
    return hermes.threadPage({ cursor: params?.cursor });
  }
  // Owner's law: hermes is the DEFAULT gateway for plain chat; claude-code and
  // codex are for driving coding sessions. A start that names no engine and
  // expresses no model preference IS plain chat, so it lands on hermes here
  // rather than falling through to codex. Missing Hermes access is an explicit
  // failure: silently changing engines would violate the selected/default route.
  if (isHermesThreadStart(method, params)) {
    requireHermesGateway(HERMES_ENABLED);
    const thread = await hermes.startThread(params?.model);
    return {
      thread: {
        ...thread,
        model: thread.model,
        provider: 'hermes',
        routeLabel: hermesRouteLabel(thread.model),
      },
    };
  }
  if (!hermes.owns(threadId)) return undefined;
  switch (method) {
    case 'turn/start': {
      const text = await prepareHermesInput(params?.input, uploads);
      unarchiveHermesThread(threadId);
      await hermes.startTurn(threadId, text, String(params?.clientUserMessageId ?? Date.now()), params?.model, {contextEvidence:personalContext ? contextPrompt(personalContext,hermesInputText(text)) : undefined, echo: hermesEchoContent(params?.input), surfaceInstructions: automationInstructions(automations, params?.automationDeviceId)});
      return {};
    }
    case 'turn/steer': {
      const text = await prepareHermesInput(params?.input, uploads);
      await hermes.steer(threadId, params?.expectedTurnId, text);
      return {};
    }
    case 'turn/interrupt': {
      await hermes.interrupt(threadId);
      return {};
    }
    case 'thread/read':
    case 'thread/resume': {
      const thread = await hermes.resume(threadId);
      return {
        thread: {
          ...thread,
          model: thread.model,
          provider: 'hermes',
          routeLabel: hermesRouteLabel(thread.model),
        },
      };
    }
    case 'thread/archive':
      // The gateway session survives (it's history) — the thread just
      // leaves the drawer via a persisted hide list.
      archiveHermesThread(threadId);
      hermes.evict(threadId);
      return {};
    case 'thread/name/set':
      await hermes.rename(threadId, params?.name);
      return {};
    case 'thread/model/set': {
      // Another model for this conversation, in place (null follows the helm
      // default) from its next turn. Falling through to "does not support"
      // made every client open a blank chat for a model pick.
      let pinned: ReturnType<HermesEngine['setThreadModel']>;
      try { pinned = hermes.setThreadModel(threadId, params?.model); }
      catch (err) { throw new HttpError(400, 'invalid', false, (err as Error).message); }
      return { ...pinned, provider: 'hermes', routeLabel: hermesRouteLabel(pinned.model) };
    }
    default:
      throw new HttpError(400, 'unsupported', false, `The hermes engine does not support ${method}.`);
  }
}

/**
 * Claude-engine calls answered in the codex RPC vocabulary, so the client
 * speaks one dialect. Returns undefined when the call is codex's business.
 */
async function claudeRpc(method: string, params: any): Promise<unknown | undefined> {
  const threadId = params?.threadId;

  if (method === 'thread/start' && params?.engine === 'claude') {
    if (!CLAUDE_ENABLED) throw new HttpError(403, 'engine_disabled', false, 'The claude engine is disabled on this helm.');
    const thread = claude.startThread({ cwd: params?.cwd ?? null, mode: params?.engineMode ?? null });
    return {
      thread: {
        ...thread,
        model: CLAUDE_MODEL_LABEL,
        provider: 'claude',
        routeLabel: claudeRouteLabel(CLAUDE_MODEL_LABEL),
      },
    };
  }

  if (!claude.owns(threadId)) return undefined;
  const sessionId = String(threadId).slice('claude-'.length);
  if (
    claudeTakeovers.has(threadId) &&
    method !== 'thread/resume' &&
    method !== 'thread/read' &&
    method !== 'thread/status'
  ) {
    throw new HttpError(409, 'handoff_in_progress', true, 'Claude handoff is in progress; retry when Take control finishes.');
  }

  switch (method) {
    case 'turn/start': {
      if (claudeTakeovers.has(threadId)) {
        throw new HttpError(409, 'handoff_in_progress', true, 'Claude handoff is in progress; retry when Take control finishes.');
      }
      // Writing into a session some terminal holds live would fork its
      // context and interleave the transcript — watch it instead, take over
      // once it lets go. Our own spawned process is in that registry too;
      // holding the pipe means the live entry is us.
      if (!claude.hasProc(threadId)) {
        const live = (await liveSessionMap(CLAUDE_BIN)).get(sessionId);
        if (live) {
          throw new HttpError(409, 'live_elsewhere', false,
            'This session is live in another terminal — read-only until it goes idle.',
          );
        }
      }
      if (claudeTakeovers.has(threadId)) {
        throw new HttpError(409, 'handoff_in_progress', true, 'Claude handoff is in progress; retry when Take control finishes.');
      }
      stopWatch(threadId, { forget: true }); // taking over ends the tail; the engine streams now
      const parts: any[] = Array.isArray(params?.input) ? params.input : [];
      const text = parts
        .filter((p) => p?.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
      const images = parts
        .filter((p) => p?.type === 'localImage' && typeof p.path === 'string')
        .map((p) => p.path);
      const clientId =
        typeof params?.clientUserMessageId === 'string' ? params.clientUserMessageId : undefined;
      const { turnId } = claude.startTurn(threadId, text, images, clientId);
      return { turn: { id: turnId } };
    }
    case 'turn/interrupt':
      if (claudeTakeovers.has(threadId)) throw new HttpError(409, 'handoff_in_progress', true, 'Claude handoff is in progress.');
      claude.interrupt(threadId);
      return {};
    case 'thread/resume':
    case 'thread/read': {
      let thread = claude.resumeThread(threadId);
      const live = claude.hasProc(threadId) ? undefined : (await liveSessionMap(CLAUDE_BIN)).get(sessionId);
      // A live session's cached history is only as current as its tail: with
      // no watch running and no cursor to continue from, read it again.
      if (live && thread.turns.length && !hasWatch(threadId) && !hasHandoff(threadId)) {
        claude.dropHistory(threadId);
        thread = claude.resumeThread(threadId);
      }
      if (!thread.turns.length) {
        // Nothing in memory — the session store on disk has the history
        // (any session on this machine, ours-after-a-restart included).
        const disk = await hydrateSession(threadId, sessionId).catch(() => null);
        if (disk) {
          claude.primeThread(threadId, { items: disk.items, cwd: disk.cwd, name: disk.title });
          thread = claude.resumeThread(threadId);
        }
      }
      let readOnly = false;
      let terminal = terminalInfo(null);
      if (live) {
        readOnly = true;
        terminal = terminalInfo(live);
        watchSession({ threadId, sessionId, bin: CLAUDE_BIN, emit: claudeWatchEmit, onModel: (model) => claudeModels.set(threadId, model) });
        // Rows written since the last tick (or since a stopped watch's cursor)
        // land in the history before it is answered.
        await catchUpWatch(threadId).catch(() => false);
        thread = claude.resumeThread(threadId);
      }
      // What the session really runs (a wrapper may pin any model), not the
      // helm's one configured label.
      if (!claudeModels.has(threadId)) {
        const actual = await sessionModel(sessionId).catch(() => null);
        if (actual) claudeModels.set(threadId, actual);
      }
      const model = claudeModelFor(threadId);
      return {
        thread: {
          ...thread,
          model,
          provider: 'claude',
          routeLabel: claudeRouteLabel(model),
          readOnly,
          terminal,
          queued: claudeQueue.list(threadId),
          // The engine's word on its run, so a client that missed the turn's end while its
          // stream was down settles it on this re-read. A terminal's run is that terminal's.
          ...(readOnly ? {} : claude.runState(threadId)),
        },
      };
    }
    case 'thread/status': {
      // Lightweight ground truth for a client healing from a missed SSE
      // event: fresh liveness, terminal validity, and the durable queue.
      let readOnly = false;
      let terminal = terminalInfo(null);
      if (!claude.hasProc(threadId)) {
        // Polled every 2.5 s by every client; the cached map is fresh enough
        // here and a forced listing per poll spawned `claude agents --json`
        // per config home each time (event-loop saturation, 2026-09-19).
        const live = (await liveSessionMap(CLAUDE_BIN)).get(sessionId);
        if (live) {
          readOnly = true;
          terminal = terminalInfo(live);
          watchSession({ threadId, sessionId, bin: CLAUDE_BIN, emit: claudeWatchEmit, onModel: (model) => claudeModels.set(threadId, model) });
        }
      }
      return { readOnly, terminal, queued: claudeQueue.list(threadId) };
    }
    case 'thread/takeover': {
      if (claude.hasProc(threadId)) {
        return {
          takenOver: false,
          alreadyOwned: true,
          thread: {
            ...claude.resumeThread(threadId),
            readOnly: false,
            terminal: terminalInfo(null),
            queued: claudeQueue.list(threadId),
          },
        };
      }
      if (claudeTakeovers.has(threadId) || queueDraining.has(threadId)) {
        throw new HttpError(409, 'handoff_in_progress', true, 'Claude is already changing owners; refresh and retry.');
      }
      const pid = Number(params?.pid);
      const procStart = Number(params?.procStart);
      if (
        !Number.isSafeInteger(pid) || pid <= 0 ||
        !Number.isSafeInteger(procStart) || procStart <= 0
      ) {
        throw new HttpError(409, 'conflict', false, 'The takeover lease is invalid; refresh the session first.');
      }

      claudeTakeovers.add(threadId);
      try {
        // Resolve the complete post-compaction history and its cwd before the
        // terminal owner is touched. releaseDirectSession revalidates the
        // identity after this potentially slow read, closing the TOCTOU gap.
        const disk = await hydrateSession(threadId, sessionId).catch(() => null);
        if (!disk) throw new Error('Claude history could not be loaded; the terminal was left running.');
        claude.primeThread(threadId, { items: disk.items, cwd: disk.cwd, name: disk.title });

        await releaseDirectSession(CLAUDE_BIN, sessionId, { pid, procStart });
        if ((await liveSessionMap(CLAUDE_BIN, true)).has(sessionId)) {
          throw new HttpError(409, 'conflict', false, 'Another Claude process claimed the session during handoff.');
        }

        stopWatch(threadId, { forget: true });
        const claimed = claude.claimThread(threadId);
        if (!claimed.pid) throw new Error('Claude could not be resumed under Tiller control.');
        return {
          takenOver: true,
          pid: claimed.pid,
          thread: {
            ...claude.resumeThread(threadId),
            readOnly: false,
            terminal: terminalInfo(null),
            queued: claudeQueue.list(threadId),
          },
        };
      } finally {
        claudeTakeovers.delete(threadId);
      }
    }
    case 'thread/name/set':
      claude.setName(threadId, String(params?.name ?? ''));
      return {};
    case 'thread/setMode':
      // Live permission-mode switch: applies to the running child immediately
      // (set_permission_mode control) and to any future respawn.
      claude.setMode(threadId, String(params?.mode ?? ''));
      return {};
    case 'thread/archive':
      stopWatch(threadId, { forget: true });
      claude.archive(threadId);
      claudeQueue.removeThread(threadId);
      emitClaudeQueue(threadId);
      return {};
    case 'turn/steer': {
      const parts: any[] = Array.isArray(params?.input) ? params.input : [];
      const text = parts
        .filter((p) => p?.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
      if (!text.trim()) throw new HttpError(400, 'invalid', false, 'Nothing to steer with.');
      claude.steer(
        threadId,
        text,
        typeof params?.clientUserMessageId === 'string' ? params.clientUserMessageId : undefined,
        typeof params?.expectedTurnId === 'string' ? params.expectedTurnId : undefined,
      );
      return {};
    }
    case 'turn/queue': {
      const parts: any[] = Array.isArray(params?.input) ? params.input : [];
      if (parts.some((part) => part?.type === 'image' || part?.type === 'localImage')) {
        throw new HttpError(400, 'invalid', false, 'Queue-until-free accepts text messages only; take over for attachments.');
      }
      const text = parts
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
      const row = claudeQueue.enqueue(
        threadId,
        text,
        typeof params?.clientUserMessageId === 'string' ? params.clientUserMessageId : undefined,
      );
      emitClaudeQueue(threadId);
      void drainClaudeQueue(threadId);
      return { queued: row };
    }
    case 'turn/queue/cancel': {
      const id = typeof params?.queueId === 'string' ? params.queueId : '';
      if (!id) throw new HttpError(400, 'invalid', false, 'Expected a queue id.');
      const removed = claudeQueue.remove(id, threadId);
      if (!removed) throw new HttpError(409, 'conflict', false, 'That queued message is no longer waiting.');
      emitClaudeQueue(threadId);
      return {};
    }
    case 'turn/terminal-send':
    case 'turn/terminal-steer': {
      if (claudeTakeovers.has(threadId)) throw new HttpError(409, 'handoff_in_progress', true, 'Claude handoff is in progress.');
      const parts: any[] = Array.isArray(params?.input) ? params.input : [];
      if (parts.some((part) => part?.type === 'image')) {
        throw new HttpError(400, 'invalid', false, 'Terminal injection accepts text and files uploaded to this helm only.');
      }
      // `input` parts (the turn/start shape) or a bare `text`. Attached uploads (`localImage`, any
      // file type) become "Attached image …: /path" lines the TUI can open (owner 2026-09-20).
      const attached = terminalAttachments(parts);
      const text = terminalInjectionText(
        parts.length
          ? parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n')
          : typeof params?.text === 'string' ? params.text : '',
        attached,
      );
      if (!text) throw new HttpError(400, 'invalid', false, method === 'turn/terminal-steer' ? 'Nothing to steer with.' : 'Nothing to send to the terminal.');
      // A paste and Enter into an open question dialog would pick whatever option has focus.
      if (method === 'turn/terminal-send' && liveQuestions.blocks(threadId)) {
        throw new HttpError(409, 'conflict', false, 'This session is waiting on its question. Answer it in the question card; nothing was sent.');
      }
      const clientId =
        typeof params?.clientId === 'string' && params.clientId ? params.clientId
          : typeof params?.clientUserMessageId === 'string' && params.clientUserMessageId ? params.clientUserMessageId
            : undefined;
      // The echo needs a watch to hand the real transcript row to; a client
      // that never opened the thread gets one now (thread/status arms the same).
      if (!claude.hasProc(threadId)) {
        watchSession({ threadId, sessionId, bin: CLAUDE_BIN, emit: claudeWatchEmit, onModel: (model) => claudeModels.set(threadId, model) });
      }
      const write = { threadId, clientId, emit: claudeWatchEmit, images: attached.map((a) => a.path) };
      if (method === 'turn/terminal-steer') {
        // Escape, clear the restored prompt line, wait for the prompt, paste.
        const steered = await steerTerminal(CLAUDE_BIN, sessionId, text, write);
        return { terminal: steered, steered: true };
      }
      const sent = await sendToTerminal(CLAUDE_BIN, sessionId, text, write);
      return { terminal: sent };
    }
    case 'turn/terminal-interrupt': {
      if (claudeTakeovers.has(threadId)) throw new HttpError(409, 'handoff_in_progress', true, 'Claude handoff is in progress.');
      // The TUI's Escape — stops the running turn so a steer lands as the
      // next real user turn. Explicit action; the terminal owner sees it.
      const stopped = await interruptTerminal(CLAUDE_BIN, sessionId);
      return { terminal: stopped };
    }
    case 'thread/fork':
      throw new HttpError(400, 'unsupported', false, 'Claude threads cannot be forked yet.');
    default:
      throw new HttpError(400, 'unsupported', false, `The claude engine does not support ${method}.`);
  }
}

// Codex thread history must survive engine respawns: after a service restart
// the app-server child spends minutes re-indexing years of rollouts, and in
// that window its thread/list comes back empty (or errors). The phone drawer
// fetches once per app session, so one fetch in the gap looked permanently
// codex-less. Persist the last good list and serve it whenever the live leg
// has nothing better.
const CODEX_THREADS_CACHE = path.join(
  process.env.TILLER_STATE_DIR ?? '.',
  'codex-threads.json',
);

function loadCodexThreadCache(): unknown[] {
  try {
    const rows = JSON.parse(readFileSync(CODEX_THREADS_CACHE, 'utf8'));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** Codex pages `thread/list` by `limit`; both clients send `pageSize`, which codex ignores (25 rows). */
function codexListParams(params: unknown): unknown {
  if (!params || typeof params !== 'object') return params;
  const { pageSize, ...rest } = params as Record<string, unknown>;
  return typeof pageSize === 'number' && rest.limit == null ? { ...rest, limit: pageSize } : rest;
}

async function codexThreadList(params: unknown): Promise<unknown> {
  let result: { data?: unknown[] };
  try {
    result = (await codex.rpc('thread/list', codexListParams(params))) as { data?: unknown[] };
  } catch (err) {
    const cached = loadCodexThreadCache();
    if (!cached.length) throw err;
    console.error(`[codex] thread/list failed, serving cache: ${(err as Error).message}`);
    return { data: cached };
  }
  if (Array.isArray(result?.data) && result.data.length) {
    try {
      mkdirSync(path.dirname(CODEX_THREADS_CACHE), { recursive: true });
      const temporary = `${CODEX_THREADS_CACHE}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(result.data), { mode: 0o600 });
      renameSync(temporary, CODEX_THREADS_CACHE);
    } catch (err) {
      console.error(`[codex] thread cache write failed: ${(err as Error).message}`);
    }
    return result;
  }
  const cached = loadCodexThreadCache();
  if (!cached.length) return result;
  return { ...(result && typeof result === 'object' ? result : {}), data: cached };
}

const cachedCodexThreadList = backgroundHistory(codexThreadList, () => ({ data: loadCodexThreadCache() }));

/** Pass a JSON-RPC call through to the engine that owns it. */
app.post('/api/rpc', requireAuth, async (req, res) => {
  if (laptop && req.headers['x-tiller-laptop-hop']) {
    res.status(508).json({ error: 'Laptop bridge points back to a bridge server.', code: 'loop', retryable: false }); return;
  }
  const { method, params } = req.body ?? {};
  if (typeof method !== 'string' || !method) {
    res.status(400).json({ error: 'Expected { method, params? }', code: 'invalid', retryable: false });
    return;
  }
  try {
    res.json({ result: await dispatchRpc(method, params) });
  } catch (err) {
    // The engine's own answer (HttpError) keeps its status; anything else is
    // an upstream failure. See httpError.ts for what each status promises.
    const { status, body } = errorResponse(err);
    res.status(status).json(body);
  }
});

/** Both public dialects share engine selection, ownership checks and errors. */
const turnSubmissions = new TurnSubmissions(path.join(process.env.TILLER_STATE_DIR ?? '.', 'turn-submissions.json'));
async function dispatchRpc(method: string, params: any): Promise<any> {
  const result = await deployGate.run(() => turnSubmissions.run(method, params, () => dispatchEngineRpc(method, params)));
  const title = result?.thread?.readOnly && sessionNaming?.title(result.thread.id);
  const named = title ? { ...result, thread: { ...result.thread, title, name: title } } : result;
  // The names the drawer shows are the names notification cards use.
  if (method.startsWith('thread/')) threadDirectory.observeResult(method, named);
  // A resumed codex/Hermes thread can hold pasted or generated images as base64.
  return method.startsWith('thread/') ? externalizeInlineMedia(named) : named;
}

async function dispatchEngineRpc(method: string, params: any): Promise<any> {
    if (ISOLATED) {
      if (!isolatedRpc(method, params)) throw new HttpError(403, 'forbidden', false, 'Operation unavailable in this private chat instance.');
      if(method==='command/exec'){
        const r=await fetch(PROXY_URL+'/v1/private/code',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command:params.command[3]}),signal:AbortSignal.timeout(40000)});
        if(!r.ok)throw new HttpError(503, 'unavailable', true, 'Workspace code service unavailable or busy.');
        return r.json();
      }
      // Every thread here is Hermes, so any cursor is a Hermes cursor.
      if (method === 'thread/list') {
        if (params?.cursor != null || params?.engine === 'hermes') return hermes.threadPage({ cursor: params?.cursor });
        const page = await hermes.listThreadPage();
        return { data: page.data, hermesCursor: page.nextCursor };
      }
      if (params?.model && !['hermes-agent', hermesDefaultModel()].includes(params.model) &&
          !(process.env.TILLER_ISOLATED_FULL_MODELS === '1' && typeof params.model === 'string' && params.model.startsWith('tiller-proxy::'))) throw new HttpError(403, 'forbidden', false, 'Model unavailable in this private instance.');
      const result = await hermesRpc(method, method === 'thread/start' ? { ...params, engine: 'hermes' } : params);
      if (result === undefined) throw new HttpError(400, 'unsupported', false, 'Unknown private chat operation.');
      return result;
    }
    // Device-local privacy preference: no host-wide Codex/history discovery.
    // Read our durable summaries only: never ask Codex to scan host history.
    if (method === 'thread/list' && params?.includeLaptopSessions === false) {
      // `hermesCursor` pages on with `thread/list { engine: 'hermes', cursor }`.
      const gateway = HERMES_ENABLED ? await hermes.listThreadPage() : { data: [], nextCursor: null };
      return { data: [
        ...gateway.data,
        ...(CLAUDE_ENABLED ? claude.listThreads().map(row => ({ ...row, tillerOwned: true })) : []),
        ...ownedCodex.list(),
      ], hermesCursor: gateway.nextCursor };
    }
    if (localThreadId(params?.threadId)) {
      if (!laptop) throw new HttpError(503, 'unavailable', false, 'Laptop connection is not configured.');
      return laptop.rpc(method, params, uploads);
    }
    if (typeof params?.threadId === 'string' && params.threadId.startsWith('terminal-')) {
      const id = params.threadId;
      if (method === 'thread/resume' || method === 'thread/read') return { thread: await terminalThread(id, { sinceVersion: typeof params.sinceVersion === 'string' ? params.sinceVersion : undefined, emit: broadcast }) };
      if (method === 'thread/status') {
        // Validates ownership without reading the rollout; pollers compare
        // rolloutSize/rolloutMtime and only resume when they move.
        return { readOnly: true, terminal: terminalCapability, queued: [], ...(await terminalStatus(id)) };
      }
      if (method === 'turn/terminal-interrupt' || method === 'turn/interrupt') return terminalInterrupt(id);
      if (method === 'turn/terminal-send' || method === 'turn/terminal-steer') {
        const input = params.input ?? (typeof params.text === 'string' ? [{ type: 'text', text: params.text }] : undefined);
        const textPart = (p: any) => p?.type === 'text' && typeof p.text === 'string';
        const filePart = (p: any) => p?.type === 'localImage' && typeof p.path === 'string';
        if (!Array.isArray(input) || input.some(p => !textPart(p) && !filePart(p))) {
          throw new HttpError(400, 'invalid', false, 'Live terminals accept text and files uploaded to this helm only.');
        }
        const attached = terminalAttachments(input);
        const text = terminalInjectionText(input.filter(textPart).map(p => p.text).join('\n'), attached);
        const clientId = typeof params.clientId === 'string' && params.clientId ? params.clientId : undefined;
        const steered = method === 'turn/terminal-steer';
        // A paste and Enter into an open question dialog would pick whatever option has focus.
        if (!steered && liveQuestions.blocks(id)) {
          throw new HttpError(409, 'conflict', false, 'This session is waiting on its question. Answer it in the question card; nothing was sent.');
        }
        const result = await terminalSend(id, text, { clientId, steer: steered });
        broadcast('item/completed', { threadId: id, item: noteTerminalEchoItem(id, text, clientId, steered, attached.map(file => file.path)) });
        return result;
      }
      throw new HttpError(400, 'unsupported', false, 'This is the original live terminal. Use Send now or interrupt; queued takeover is not supported.');
    }
    const fromClaude = await claudeRpc(method, params);
    if (fromClaude !== undefined) {
      return fromClaude;
    }
    const fromHermes = await hermesRpc(method, params);
    if (fromHermes !== undefined) {
      return fromHermes;
    }
    // With the coding engines hidden, listing must not spawn Codex: a resident
    // app-server with no ChatGPT login logged three 401s every three minutes,
    // for days, and served nothing the cache does not already hold.
    const result =
      method === 'thread/list'
        ? structuredClone(!AGENT_ROUTES
          ? { data: params?.archived || params?.cursor ? [] : loadCodexThreadCache() }
          : params?.archived || params?.cursor || params?.modelProviders || params?.sourceKinds
            ? await codexThreadList(params ?? null)
            : cachedCodexThreadList(params ?? null))
        : method === 'thread/resume' || method === 'thread/read'
          ? await codexHistory((m, p) => codex.rpc(m, p), method, params)
          : await codex.rpc(method, params ?? null);
    // Track what model each thread runs on so replies can be footered.
    if (method === 'thread/start') {
      const id = (result as { thread?: { id?: string } })?.thread?.id;
      if (id) {
        ownedCodex.record((result as any).thread);
        threadModels.set(id, {
          model: typeof params?.model === 'string' ? params.model : null,
          provider: typeof params?.modelProvider === 'string' ? params.modelProvider : null,
        });
      }
    } else if (method === 'turn/start' && typeof params?.threadId === 'string') {
      const preview = params.input?.find((part: any) => part?.type === 'text')?.text;
      ownedCodex.update(params.threadId, {
        updatedAt: Math.floor(Date.now() / 1000),
        ...(typeof preview === 'string' ? { preview: preview.slice(0, 160) } : {}),
      });
      if (typeof params?.model === 'string') {
        const prior = threadModels.get(params.threadId);
        threadModels.set(params.threadId, {
          model: params.model,
          provider: prior?.provider ?? null,
        });
      }
    }
    if (typeof params?.threadId === 'string') {
      if (method === 'thread/name/set') ownedCodex.update(params.threadId, { name: params.name });
      if (method === 'thread/archive' || method === 'thread/unarchive') {
        ownedCodex.update(params.threadId, { archived: method === 'thread/archive' });
      }
    }
    if (method === 'thread/list' && Array.isArray((result as any)?.data)) {
      (result as any).data = (result as any).data.map((row: any) => ({ ...row, tillerOwned: ownedCodex.has(row.id) }));
    }
    // Live claude threads join the drawer alongside codex history.
    if (method === 'thread/list' && CLAUDE_ENABLED) {
      const mine = claude.listThreads();
      if (mine.length && result && typeof result === 'object') {
        const data = (result as { data?: unknown[] }).data;
        if (Array.isArray(data)) data.unshift(...mine.map(row => ({ ...row, tillerOwned: true })));
      }
    }
    // A cursor pages Codex history; Hermes pages through `engine: 'hermes'`, so
    // its first page is not prepended to every later page again.
    if (method === 'thread/list' && HERMES_ENABLED && params?.cursor == null) {
      const gateway = await hermes.listThreadPage().catch(() => ({ data: [], nextCursor: null }));
      if (result && typeof result === 'object') {
        const data = (result as { data?: unknown[] }).data;
        if (gateway.data.length && Array.isArray(data)) data.unshift(...gateway.data);
        // Older Hermes conversations: `thread/list { engine: 'hermes', cursor }`.
        (result as { hermesCursor?: string | null }).hermesCursor = gateway.nextCursor;
      }
    }
    return result;
}

/**
 * Models come from two catalogues: codex's own (ChatGPT-auth models) and the
 * local ai-proxy pool. The browser gets one merged list so the picker can offer
 * both without knowing the topology. The proxy's `/health` (per-upstream key
 * counts + circuit breakers) is joined in so the picker can flag dry pools.
 */
/**
 * `routesOnly` is the startup shape: engines + the operator default, no codex
 * model/list (spawns codex) and no four-figure proxy catalogue (600 KB). The
 * clients adopt the default from this in one small round trip and fetch the
 * full list only when the picker opens.
 */
async function modelCatalogue(routesOnly = false) {
  const catalogue: {
    id: string;
    label: string;
    provider: string | null;
    upstream?: string;
    dry?: boolean;
  }[] = [];

  // Engines lead the list — they're different animals, not models.
  if (HERMES_ENABLED) {
    catalogue.push({
      id: 'hermes-agent',
      // Named by the model hermes actually runs — "hermes-agent" told the
      // owner nothing about what was answering.
      label: hermesRouteLabel(hermesDefaultModel()),
      provider: 'hermes',
      upstream: 'hermes gateway · skills',
    });
  }
  if (CLAUDE_ENABLED && AGENT_ROUTES && !ISOLATED) {
    catalogue.push({
      id: 'claude-code',
      label: claudeRouteLabel(CLAUDE_MODEL_LABEL),
      provider: 'claude',
      upstream: 'engine · OAuth · interrupt & steer',
    });
  }

  if (!routesOnly && AGENT_ROUTES && !ISOLATED) {
    try {
      const native = (await codex.rpc('model/list', {})) as { data?: any[] };
      for (const model of native?.data ?? []) {
        catalogue.push({
          id: model.id,
          label: model.displayName ?? model.id,
          provider: null,
        });
      }
    } catch {
      /* codex may be unauthenticated; the proxy pool can still serve */
    }
  }

  let proxy: { reachable: boolean; pools: number; dry: number } | null = null;

  if (PROXY_URL && !routesOnly && (!ISOLATED || process.env.TILLER_ISOLATED_FULL_MODELS === '1')) {
    // Health map: upstream name → dry (no live keys, or breaker open).
    const dryByPool = new Map<string, boolean>();
    try {
      const response = await fetch(`${PROXY_URL}/health`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) throw new Error('Proxy health request failed');
      const body = (await response.json()) as {
        providers?: Record<string, { active_keys?: number; circuit_breaker_open?: boolean }>;
      };
      const pools = Object.entries(body?.providers ?? {});
      for (const [name, pool] of pools) {
        dryByPool.set(
          name.toLowerCase(),
          (pool.active_keys ?? 0) === 0 || pool.circuit_breaker_open === true,
        );
      }
      proxy = {
        reachable: true,
        pools: pools.length,
        dry: [...dryByPool.values()].filter(Boolean).length,
      };
    } catch {
      /* health is best-effort */
    }

    try {
      if (!proxyModels) {
        await refreshProxyModels();
      } else if (Date.now() - proxyModels.at > PROXY_MODELS_TTL) {
        void refreshProxyModels().catch(() => {});
      }
    } catch {
      /* nothing cached and the refresh failed — the picker gets no pool */
    }
    if (proxyModels) {
      for (const model of proxyModels.data) {
        if ('tiller-proxy::' + model.id === hermesDefaultModel() || model.id === 'cr/gpt-5.6-luna') continue;
        const upstream = (model.owned_by ?? '').toLowerCase();
        const known = upstream && upstream !== 'system' && dryByPool.has(upstream);
        catalogue.push({
          id: 'tiller-proxy::' + model.id,
          label: model.id,
          provider: 'hermes',
          ...(known ? { upstream, dry: dryByPool.get(upstream) } : {}),
        });
      }
      proxy ??= { reachable: true, pools: 0, dry: 0 };
    } else {
      proxy ??= { reachable: false, pools: 0, dry: 0 };
    }
  }

  // A box with broken ChatGPT auth makes "default" a landmine — the operator
  // can name a known-good model that fresh clients adopt automatically.
  const suggested =
    process.env.TILLER_DEFAULT_MODEL != null
      ? {
          id: process.env.TILLER_DEFAULT_MODEL,
          // The hermes engine row is named by its actual model.
          label:
            process.env.TILLER_DEFAULT_MODEL === 'hermes-agent' && hermesDefaultModel()
              ? hermesRouteLabel(hermesDefaultModel())
              : process.env.TILLER_DEFAULT_MODEL,
          provider: process.env.TILLER_DEFAULT_PROVIDER ?? null,
        }
      : null;

  const unique = catalogue.filter((model, index, rows) =>
    rows.findIndex(row => row.id === model.id && row.provider === model.provider) === index);
  return { models: unique, proxy, suggested };
}

app.get('/api/models', requireAuth, async (req, res) => {
  const catalogue = await modelCatalogue(req.query.scope === 'routes');
  const pin = hermesDefaultPin();
  res.json({
    ...catalogue,
    ...desktopModels(catalogue),
    hermesDefault: { model: hermesDefaultModel(), env: hermesEnvDefaultModel(), pinned: pin !== null, ...(pin ? { since: pin.since, reason: pin.reason } : {}) },
  });
});

/** Workspace-local default. State directory and gateway are workspace scoped. */
app.post('/api/hermes/default', requireAuth, (req, res) => {
  try {
    if (req.body?.model === null || req.body?.model === undefined) {
      clearHermesDefaultPin();
    } else {
      const model = selectedHermesModel(req.body.model);
      if (ISOLATED && model !== hermesDefaultModel() && !model.startsWith('tiller-proxy::')) throw new Error('Model is not available in this workspace.');
      pinHermesDefault(model, 'set in workspace');
    }
    const pin = hermesDefaultPin();
    broadcast('tiller/defaultModel', { model: hermesDefaultModel(), since: pin?.since ?? Date.now(), reason: pin?.reason ?? 'pin cleared' });
    res.json({ model: hermesDefaultModel(), pinned: pin !== null });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

/** A live row's drawer fields, beyond the browse row: identity, status, TL;DR, model. */
async function liveRowFields(info: LiveInfo, wrapper: string, sessionId: string, title: string) {
  const tail = await sessionTail(sessionId).catch(() => ({ model: null, lastPrompt: null }));
  // Claude Code 2.1.28x registry states: busy, shell (a `!` command is running),
  // idle, waiting (blocked on the owner — `waitingFor` says on what). Waiting
  // stays out of the busy/idle contract; clients fall back to `live.state`.
  const status = info.state === 'busy' || info.state === 'shell' ? 'busy' : info.state === 'idle' ? 'idle' : null;
  return {
    agentName: liveAgentName(info, title),
    agentStatus: status,
    ...(info.state === 'waiting' && info.waitingFor ? { waitingFor: info.waitingFor } : {}),
    agentStatusAt: info.statusUpdatedAt,
    lastPrompt: tail.lastPrompt,
    model: tail.model,
    wrapper,
    startedAt: info.startedAt,
  };
}

type SessionsPayload = { desktop: Record<string, unknown>; headedAgents: unknown[]; sessions: unknown[] };
const SESSIONS_PAYLOAD_TTL_MS = 2000;
const sessionsPayloadCache = new InventoryMemo<SessionsPayload>(SESSIONS_PAYLOAD_TTL_MS);
const sessionNaming = ISOLATED || laptop ? null : new SessionNaming(PROXY_URL,
  path.join(process.env.TILLER_STATE_DIR ?? '.', 'session-names.json'), {
    model: process.env.TILLER_SESSION_NAMING_MODEL,
    enabled: process.env.TILLER_SESSION_NAMING !== '0',
    onChange: () => {
      sessionsPayloadCache.clear();
      if (CLAUDE_ENABLED) pushSessions('names');
    },
  });

/**
 * Every Claude Code session on this machine — any project, any lifetime —
 * joined with the live registry. Rows whose session a terminal holds right
 * now carry `live`; rows whose process is ours carry `ours` (fully writable,
 * it's just a tiller thread). Everything else opens read/write via --resume.
 *
 * One code path serves the GET route and the `tiller/sessions` push; the
 * result is memoised for two seconds so a push and the GET that follows it
 * share one inventory.
 */
function sessionsPayload(limit: number, source: 'get' | 'push', includeDetached = false): Promise<SessionsPayload> {
  return allSessionsPayload(limit, source).then(value => displaySessionInventory(value, includeDetached));
}

function allSessionsPayload(limit: number, source: 'get' | 'push'): Promise<SessionsPayload> {
  if (laptop) return laptop.sessions(limit, true);
  // All callers share the full inventory; display limits never start parallel scans.
  return sessionsPayloadCache.get(() => buildSessionsPayload(120, source), source === 'push').then(value => {
    let history = 0;
    return { ...value, sessions: value.sessions.filter((row: any) => row.live || row.detached || ++history <= limit) };
  });
}

async function buildSessionsPayload(limit: number, source: 'get' | 'push'): Promise<SessionsPayload> {
  const startedAt = Date.now();
  const [rows, live, desktop, panes] = await Promise.all([
    browseSessions(limit),
    liveSessionMap(CLAUDE_BIN, source === 'push'),
    inspectDesktopSessions(),
    terminalPanes(),
  ]);
  // One tmux inventory for every live row: pane match (socket + current
  // target) and whether a visible client heads it.
  const headed = await headedTerminals(live.entries(), desktop);
  // A just-opened TUI has a valid live registry entry before its first
  // prompt creates a transcript. Include it immediately so the phone can
  // drive a genuinely brand-new headed session.
  const known = new Set(rows.map((row) => row.sessionId));
  const liveOnly = await Promise.all([...live.entries()]
    .filter(([sessionId]) => !known.has(sessionId))
    .map(([sessionId, info]) => liveSessionRow(sessionId, info)));
  const sessions = await Promise.all([...liveOnly, ...rows].map(async (row) => {
    const id = `claude-${row.sessionId}`;
    const ours = claude.hasProc(id);
    const liveInfo = ours ? null : (live.get(row.sessionId) ?? null);
    const resolved = liveInfo ? headed.get(row.sessionId) : undefined;
    const headedInfo = liveInfo && resolved?.headed ? liveInfo : null;
    const wrapper = liveInfo ? wrapperOf(liveInfo, resolved?.endpoint?.socket ?? null) : null;
    const window = liveInfo
      ? windowForAgent(desktop, {
          tmuxSession: resolved?.endpoint?.session ?? liveInfo.tmux?.split(':')[0] ?? null,
          tty: liveInfo.tty,
          pid: liveInfo.pid,
        })
      : null;
    return {
      id,
      ...row,
      // The drawer chip names the wrapper (fable/klaude/qlaude/…), not
      // the useless "interactive".
      live: headedInfo ? { ...headedInfo, wrapper, window } : null,
      detached: Boolean(liveInfo && !headedInfo),
      ours,
      window,
      ...(liveInfo && wrapper ? await liveRowFields(liveInfo, wrapper, row.sessionId, row.title) : {}),
    };
  }));
  // Visible sessions notify even before they have been opened on the phone.
  // A session parked on a question or a permission prompt (registry status
  // `waiting`) needs the human most, so it is watched first, detached or not;
  // then busy/recent ones win the eight background slots. Other detached
  // sessions only acquire a watch through an explicit open.
  const parked = (row: { sessionId?: string }) => typeof row.sessionId === 'string' && live.get(row.sessionId)?.state === 'waiting';
  const visible = [
    ...sessions.filter(row => row.live || (row.detached && parked(row)))
      .map(row => ({ id: row.id, waiting: parked(row), busy: row.live?.state === 'busy', at: row.updatedAt })),
    ...panes.filter(pane => pane.clients.some(c => desktopHasForegroundProcess(desktop, c.pid, c.tty)))
      .map(pane => ({ id: pane.id, waiting: false, ...terminalActivity(pane) })),
  ].sort((a, b) => Number(b.waiting) - Number(a.waiting) || Number(b.busy) - Number(a.busy) || b.at - a.at).slice(0, 8);
  const backgroundIds = new Set(visible.map(row => row.id));
  retainBackgroundWatches(backgroundIds);
  retainTerminalBackgroundWatches(backgroundIds);
  // A question card whose session ended while nothing watched it has nobody left to answer.
  liveQuestions.retainThreads(new Set([...[...live.keys()].map(id => `claude-${id}`), ...panes.map(pane => pane.id)]));
  for (const row of visible) {
    if (row.id.startsWith('claude-')) {
      watchSession({ threadId: row.id, sessionId: row.id.slice(7), bin: CLAUDE_BIN, emit: claudeWatchEmit, background: true,
        onModel: model => claudeModels.set(row.id, model) });
    } else {
      // The reader coalesces hydrations and thereafter reads appended bytes only.
      watchTerminalSession(row.id, broadcast);
    }
  }
  const headedCount = [...headed.values()].filter((h) => h.headed).length;
  console.log(`[claude sessions] rows=${rows.length} live=${live.size} headed=${headedCount} panes=${panes.length} ms=${Date.now() - startedAt} source=${source}`);
  return {
    desktop: {
      available: desktop.available,
      ghosttyWindows: desktop.ghosttyWindows,
      agentCount: desktop.agentCount,
      idleTerminalCount: desktop.idleTerminalCount,
    },
    headedAgents: desktop.headedAgents,
    sessions: sessionNaming!.decorate([...panes.map(pane => {
      // Same contract as the Claude rows below: `live` only while a visible
      // terminal owns the pane; running with no visible client is `detached`.
      const headed = pane.clients.some(c => desktopHasForegroundProcess(desktop, c.pid, c.tty));
      const window = windowForAgent(desktop, { tmuxSession: pane.title, tty: pane.clients[0]?.tty ?? null, pid: pane.clients[0]?.pid ?? null });
      return {
        id: pane.id, sessionId: pane.id, title: pane.title, cwd: pane.cwd,
        updatedAt: Math.floor(Date.now() / 1000), size: 0, ours: false, detached: !headed,
        live: headed ? { kind: 'interactive', state: null, name: pane.title, wrapper: pane.wrapper, window } : null,
        window, wrapper: pane.wrapper, lastPrompt: null as string | null,
      };
    }), ...sessions], async row => row.id.startsWith('terminal-')
      ? terminalNamingContext(row.id)
      : row.lastPrompt ? { identity: row.id, project: row.cwd ?? '', prompts: [row.size > 0 ? row.title : '', row.lastPrompt] } : null),
  };
}

async function sessionNamingSettings(req: Request, res: Response): Promise<void> {
  if (ISOLATED) { res.status(403).json({ error: 'Laptop session naming is owner-only.' }); return; }
  if (laptop && req.headers['x-tiller-laptop-hop']) {
    res.status(508).json({ error: 'Laptop bridge points back to a bridge server.' }); return;
  }
  if (req.method === 'POST' && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))) {
    res.status(400).json({ error: 'Expected naming settings.' }); return;
  }
  try {
    const settings = req.method === 'POST' ? req.body : undefined;
    res.json(laptop ? await laptop.sessionNaming(settings)
      : settings === undefined ? sessionNaming!.status() : sessionNaming!.configure(settings));
  } catch (error) {
    res.status(laptop ? 502 : 400).json({ error: (error as Error).message });
  }
}
app.get('/api/claude/session-naming', requireAuth, sessionNamingSettings);
app.post('/api/claude/session-naming', requireAuth, sessionNamingSettings);

/** The Live drawer's "+": spawn a fresh interactive agent session on the
 * machine this helm fronts — locally when the helm is the laptop, through the
 * bridge when it fronts the laptop. The spawned agent self-registers the way
 * a session the owner opened by hand does, so the next inventory push shows it. */
async function sessionSpawn(req: Request, res: Response): Promise<void> {
  if (ISOLATED || !CLAUDE_ENABLED) { res.status(403).json({ error: 'Agent spawning is owner-only.' }); return; }
  if (laptop && req.headers['x-tiller-laptop-hop']) {
    res.status(508).json({ error: 'Laptop bridge points back to a bridge server.' }); return;
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    res.status(400).json({ error: 'Expected an engine to spawn.' }); return;
  }
  const engine = req.body.engine === 'codex' ? 'codex' : req.body.engine === 'claude' ? 'claude' : null;
  if (!engine) { res.status(400).json({ error: 'engine must be claude or codex.' }); return; }
  try {
    const cwd = typeof req.body.cwd === 'string' && req.body.cwd.trim() ? req.body.cwd.trim() : undefined;
    const result = laptop ? await laptop.spawnSession(engine, cwd) : await spawnAgentSession(engine, { cwd });
    res.json(result);
  } catch (error) {
    // Through the bridge the laptop's own verdict (bad directory, too many
    // spawned agents, offline) arrives as an HttpError: keep its status.
    if (error instanceof SpawnError) { res.status(error.status).json({ error: error.message }); return; }
    const { status, body } = errorResponse(error);
    res.status(status).json(body);
  }
}
app.post('/api/claude/sessions/spawn', requireAuth, sessionSpawn);

/** A one-use, 60-second ticket for the screen page (screen.html), which has no
 * session of its own: the native app opens it in a browser. */
app.post('/api/screen/ticket', requireAuth, (_req, res) => {
  if (!screenRoute()) {
    res.status(404).json({ error: 'This helm has no laptop screen to show.', code: 'not_found', retryable: false });
    return;
  }
  let ticket: string;
  try { ticket = screenTickets.issue(); } catch {
    res.status(429).json({ error: 'Too many screen links are pending; try again in a minute.', code: 'busy', retryable: true });
    return;
  }
  res.set('Cache-Control', 'no-store').json({ ticket, url: `/screen.html#ticket=${encodeURIComponent(ticket)}` });
});

/** Viewer ⇄ laptop helm, byte for byte; the laptop's helm does the rest. */
function relayScreen(viewer: WebSocket, upstream: WebSocket): void {
  const early: Buffer[] = [];
  viewer.on('message', data => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    if (upstream.readyState === WebSocket.OPEN) upstream.send(bytes, { binary: true }); else early.push(bytes);
  });
  upstream.on('open', () => { for (const bytes of early.splice(0)) upstream.send(bytes, { binary: true }); });
  upstream.on('message', data => { if (viewer.readyState === WebSocket.OPEN) viewer.send(data as Buffer, { binary: true }); });
  upstream.on('close', (code, reason) => {
    if (viewer.readyState !== WebSocket.OPEN) return;
    viewer.close(code >= 3000 || code === 1000 || code === 1011 ? code : 1011, reason.toString().slice(0, 120) || 'The laptop closed the screen.');
  });
  upstream.on('error', () => { if (viewer.readyState === WebSocket.OPEN) viewer.close(1011, 'The laptop is unreachable.'); });
  viewer.on('close', () => { if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.terminate(); });
}

/** `/api/screen/ws`: the session cookie or bearer, or a ticket from /api/screen/ticket. */
export function attachScreen(server: import('node:http').Server): void {
  if (ISOLATED) return;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/api/screen/ws') return; // another listener owns this upgrade
    const refuse = (line: string) => socket.end(`HTTP/1.1 ${line}\r\n\r\n`);
    if (laptop && req.headers['x-tiller-laptop-hop']) { refuse('508 Loop Detected'); return; }
    const session = presentedToken(req);
    if (!(session && sessionValid(session)) && !screenTickets.consume(url.searchParams.get('ticket'))) { refuse('401 Unauthorized'); return; }
    const route = screenRoute();
    if (!route) { refuse('404 Not Found'); return; }
    wss.handleUpgrade(req, socket, head, viewer => {
      if (route === 'local') { void screen!.attach(viewer); return; }
      console.log('[screen] relaying a view to the laptop');
      relayScreen(viewer, laptop!.screen());
    });
  });
}

app.get('/api/claude/sessions', requireAuth, async (req, res) => {
  if (laptop && req.headers['x-tiller-laptop-hop']) {
    res.status(508).json({ error: 'Laptop bridge points back to a bridge server.' }); return;
  }
  // A private instance must not see the host's session inventory at all.
  if (!CLAUDE_ENABLED || ISOLATED) {
    res.json({ desktop: { available: false, ghosttyWindows: 0, agentCount: 0, idleTerminalCount: 0 }, headedAgents: [], sessions: [] });
    return;
  }
  try {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 40) || 40, 1), 120);
    res.json(await sessionsPayload(limit, 'get', req.query.includeDetached === '1'));
  } catch (err) {
    console.error(`[claude sessions] failed: ${(err as Error).message}`);
    res.status(502).json({ error: (err as Error).message });
  }
});

/**
 * Push the sessions inventory when the live set changes (a session starts,
 * ends, or flips busy/idle) or when the background transcript listing lands:
 * `tiller/sessions` carries exactly the GET body for the default limit.
 */
const SESSIONS_PUSH_LIMIT = 40;
let sessionsPushTimer: ReturnType<typeof setTimeout> | null = null;
let sessionsPushLastAt = 0;
function pushSessions(reason: string): void {
  if (sessionsPushTimer) return;
  const wait = Math.max(0, sessionsPushLastAt + 2000 - Date.now());
  sessionsPushTimer = setTimeout(() => {
    sessionsPushTimer = null;
    sessionsPushLastAt = Date.now();
    // Full lifetime inventory in pushes too: detached workers stay visible.
    sessionsPayload(SESSIONS_PUSH_LIMIT, 'push', true)
      .then((payload) => broadcast('tiller/sessions', payload))
      .catch((err) => console.error(`[claude sessions] push (${reason}) failed: ${(err as Error).message}`));
  }, wait);
  sessionsPushTimer.unref?.();
}
if (CLAUDE_ENABLED && !ISOLATED && !laptop) {
  startSessionsWatcher({ onChange: (reason) => pushSessions(reason) });
  watchTerminalPanes(() => { sessionsPayloadCache.clear(); pushSessions('terminals'); });
  onSessionListRefresh(() => pushSessions('list'));
}

/**
 * Serve host-local visual/audio artifacts into the transcript (codex's
 * `imageView` items carry absolute paths — screenshots it took, plots it
 * rendered; Tiller generation rows also point at audio/video files).
 * Same trust boundary as `/api/rpc` + `fs/readFile`. Known media is rendered
 * inline; every other artifact is forced to an octet-stream download so a
 * host-local HTML/script file can never execute in the helm origin.
 */
app.get('/api/fs/media', requireAuth, async (req, res) => {
  // Codex names some files as `file://` URLs (imageView items in its rollouts).
  const raw = localPathFromUri(typeof req.query.path === 'string' ? req.query.path : '');
  const laptopPath = localMediaPath(raw);
  if (laptopPath) {
    if (!laptop || ISOLATED) { res.status(403).json({ error: 'Laptop media unavailable.' }); return; }
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const upstream = await laptop.fetch('/api/fs/media?path=' + encodeURIComponent(laptopPath) + (req.query.download === '1' ? '&download=1' : ''), {
        headers: req.headers.range ? { range: req.headers.range } : {},
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
      });
      res.status(upstream.status);
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
        const value = upstream.headers.get(name); if (value) res.setHeader(name, value);
      }
      res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' });
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body as any), res);
      else res.end();
    } catch (err) { if (!res.headersSent) res.status(502).json({ error: (err as Error).message }); }
    return;
  }
  // Uploads live under .config on this host. sendFile's default dotfile
  // policy hides them, even though the upload succeeded. Only serve files
  // validated by the retention index; never enable dotfiles globally.
  if (path.isAbsolute(raw) && path.dirname(path.resolve(raw)) === uploads.directory) {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' });
    try {
      const bytes = uploads.read(raw);
      const type = MEDIA_TYPES[path.extname(raw).toLowerCase()];
      res.type(req.query.download === '1' ? 'application/octet-stream' : (type ?? 'application/octet-stream'));
      sendMediaBytes(req, res, bytes);
    } catch { res.status(404).json({ error: 'Attachment is missing or expired; upload it again.' }); }
    return;
  }
  // Images that only ever existed as base64 (pasted, generated, or a Read file
  // since overwritten): content-addressed, so a ref always means the same bytes.
  if (isInlineMediaPath(raw)) {
    const entry = readInlineMedia(raw);
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' });
    if (!entry) { res.status(404).json({ error: 'This image is no longer cached on the helm. Reopen the conversation to restore it.' }); return; }
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    if (req.query.download === '1') {
      res.type('application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${path.basename(raw).replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    } else res.type(entry.type);
    sendMediaBytes(req, res, entry.bytes);
    return;
  }
  const hermesRef = isHermesMediaPath(raw) ? raw : hermesImagePath(raw);
  if (hermesRef) {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' });
    try {
      const bytes = await readHermesMedia(hermesRef);
      res.type(path.extname(raw));
      sendMediaBytes(req, res, bytes);
    } catch { res.status(404).json({ error: 'Hermes media unavailable or exceeds the preview limit (images: 16 MB; audio: 32 MB; videos: 64 MB).' }); }
    return;
  }
  if (ISOLATED) { res.status(403).json({ error: 'Only private chat media is available.' }); return; }
  const file = path.normalize(raw);
  const type = MEDIA_TYPES[path.extname(file).toLowerCase()];
  if (!path.isAbsolute(file)) {
    res.status(400).json({ error: 'Expected an absolute path to a host artifact.' });
    return;
  }
  // The documented contract is "media extensions only", but this branch served
  // ANY absolute path whose segments contain no dot: ?path=/etc/passwd returned
  // the real file, and /etc/hostname too. Dotfiles 404'd only because express
  // hides dot-segments by default — not because of any policy here. Enforce the
  // contract instead, so the route stays a media route.
  if (!type) {
    res.status(415).json({ error: 'Only media files can be served from a host path.' });
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Ignored for <img>/<video> loads; when a media URL is opened as a document
  // (pasted link, share) it renders in an opaque origin with scripts off.
  res.setHeader('Content-Security-Policy', 'sandbox');
  const download = req.query.download === '1';
  const extension = path.extname(file).toLowerCase();
  if (!download && (extension === '.gltf' || extension === '.glb')) {
    try {
      if (statSync(file).size > 40_000_000) {
        res.status(413).json({ error: 'Model preview exceeds 40 MB; download the source file.' });
        return;
      }
      const error = embeddedModelError(readFileSync(file), extension);
      if (error) { res.status(422).json({ error }); return; }
    } catch { res.status(404).json({ error: 'The model file could not be read.' }); return; }
  }
  if (!download) {
    res.type(type);
  } else {
    res.type('application/octet-stream');
    const name = path.basename(file).replace(/[\r\n"\\]/g, '_') || 'artifact';
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  }
  // Host files change under the same name (a capture loop rewrites latest.png):
  // revalidate every time instead of send's default `public, max-age=0`.
  res.setHeader('Cache-Control', 'private, no-cache');
  // sendFile handles Range requests, so <video> can actually seek. Media in a
  // dot-directory (~/.cache, ~/.local/share, an agent's .scratch) is still
  // media: the extension check above is the policy, not the folder's name.
  res.sendFile(file, { dotfiles: 'allow', cacheControl: false }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'The artifact file could not be read.' });
  });
});

/**
 * The composer's `/` palette. Skills live on the hermes gateway and the app has
 * no gateway key of its own, so the helm proxies the catalogue (cached there).
 * Returns an empty list rather than an error when no gateway is configured —
 * the palette still has its built-in commands to show.
 */
app.get('/api/skills', requireAuth, async (_req, res) => {
  if (!HERMES_ENABLED) {
    res.json({ skills: [] });
    return;
  }
  res.json(await hermes.listSkills());
});

app.get('/api/peers', requireAuth, (_req, res) => {
  res.json({ peers: ISOLATED ? [] : PEERS });
});

// ------------------------------------------------------------------- gate

/** Physical actuation gets its own route: explicit gate id, explicit confirm, audit line. */
app.post('/api/home/gate/open', requireGateAuth, async (req, res) => {
  const requested = req.body?.gate ?? 'btzet';
  if (!isGateRequest(requested) || req.body?.confirm !== true) {
    res.status(400).json({ error: 'Expected { gate: "auto" | "btzet" | "shlomi" | "trio", confirm: true }' });
    return;
  }
  try {
    res.json(await openGate(resolveGate(requested), `route ${req.ip ?? '?'}`));
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

app.get('/api/home/gates', requireGateAuth, (_req, res) => {
  res.json({ gates: Object.entries(GATES).map(([id, gate]) => ({ id, label: gate.label })) });
});

// ------------------------------------------------------------------- push

// Reminders are the helm's own: a small local store with a due time, delivered
// through the same web-push subscriptions chat uses. The workspace assistant
// schedules real work through Hermes; this is for "remind me at six".
const stopReminders = registerReminders(app, requireAuth,
  path.join(process.env.TILLER_STATE_DIR ?? '.', 'reminders.json'),
  // A reminder stays due, and is retried, until some channel takes it.
  (payload) => notifyAll(payload));
app.get('/api/push/key', requireAuth, (_req, res) => {
  res.json({ publicKey: vapidPublicKey() });
});

app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const sub = req.body?.subscription;
  if (!sub?.endpoint) {
    res.status(400).json({ error: 'Expected { subscription }' });
    return;
  }
  if (!addSubscription(sub)) {
    res.status(400).json({ error: 'Push endpoint is not a recognised browser push service.' });
    return;
  }
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', requireAuth, (req, res) => {
  const endpoint = req.body?.endpoint;
  if (typeof endpoint === 'string') removeSubscription(endpoint);
  res.json({ ok: true });
});

// ------------------------------------------------------------------ notify

/**
 * One-shot alert from an outside watcher — today the hermes `away-watch`
 * cronjob, which fires on a real departure edge. It rides the existing SSE hub
 * rather than a second transport: the native app already holds `/api/events`
 * open, so a `tiller/notify` frame is all it needs to raise a real Android
 * notification. pushAll() covers clients that are NOT attached (web, ntfy).
 *
 * `actions` are opaque ids the client renders as buttons and posts back to
 * /api/away/goodbye; keep them short, they become notification buttons.
 */
app.post('/api/notify', requireAuth, (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  if (!title) {
    res.status(400).json({ error: 'Expected { title, body?, tag?, actions? }' });
    return;
  }
  void notifyAll({
    title,
    body: typeof req.body?.body === 'string' ? req.body.body : '',
    tag: typeof req.body?.tag === 'string' ? req.body.tag : 'tiller-notify',
    actions: Array.isArray(req.body?.actions)
      ? req.body.actions.filter((a: unknown) => typeof a === 'string').slice(0, 2)
      : [],
  });
  res.json({ ok: true, attached: subscribers.size });
});

/**
 * What waits for the owner now, as the notifications the helm raised for it (same titles and
 * tags). The Android away listener reads this after a reconnect it could not fully replay — a helm
 * restart, a gap older than the alert window — re-raises what it never showed, and drops replayed
 * prompt alerts that were answered meanwhile. `partial`: the laptop did not answer in time.
 */
app.get('/api/notify/pending', requireAuth, async (_req, res) => {
  const [approvals, clarifies] = await Promise.all([laptopPrompts('approvals'), laptopPrompts('clarifies')]);
  const pending = pendingNotifications(
    [...codex.listApprovals(), ...claude.listApprovals(), ...hermes.listApprovals(), ...approvals.rows],
    [...hermes.listClarifies(), ...claude.listClarifies(), ...codex.listClarifies(), ...liveQuestions.list(), ...clarifies.rows],
    notificationOptions,
  );
  // What pushWorthy held back at the desk must not resurface through the phone's catch-up either.
  const atDesk = laptop && pending.some((row) => isLaptopSessionThread(row.threadId)) ? await laptop.deskInUse() === true : false;
  const notifications = atDesk ? pending.filter((row) => !isLaptopSessionThread(row.threadId)) : pending;
  res.set('Cache-Control', 'private, no-store').json({ notifications, ...(approvals.partial || clarifies.partial ? { partial: true } : {}) });
});

/**
 * The "Turn off" button on the away notification. Runs the SAME home-goodbye
 * the offer was computed from (goodbye-gate reads the same inventory), so the
 * button can never drift from what the alert said was still on.
 */
const execFileAsync = promisify(execFile);
const GOODBYE = (process.env.TILLER_GOODBYE ?? '').trim();

app.post('/api/away/goodbye', requireAuth, async (req, res) => {
  if (!GOODBYE) {
    res.status(503).json({ error: 'TILLER_GOODBYE is not configured on this helm' });
    return;
  }
  const lightsOnly = req.body?.lightsOnly === true;
  const [bin, ...base] = GOODBYE.split(/\s+/).filter(Boolean);
  try {
    const { stdout } = await execFileAsync(
      bin,
      lightsOnly ? [...base, '--lights-only'] : [...base],
      { timeout: 180_000 },
    );
    const summary = stdout.trim().split('\n').slice(-6).join('\n');
    broadcast('tiller/notify', {
      title: '🏠 Goodbye mode ran',
      body: summary.slice(0, 400),
      tag: 'tiller-away-done',
      actions: [],
      ts: Date.now(),
    });
    res.json({ ok: true, output: summary });
  } catch (err) {
    console.error('[away] goodbye failed:', (err as Error).message);
    res.status(500).json({ error: 'The goodbye routine failed on the helm.' });
  }
});

// ------------------------------------------------------------------- tuya

/** relay-tuya-bridge base URL (VPS-local; the laptop reaches it via tunnel). */
const TUYA_URL = process.env.TILLER_TUYA_URL ?? '';
app.use('/api/tuya/ir', requireAuth, homeIrRouter(TUYA_URL));
app.use('/api/tuya/ac', requireAuth, homeAcRouter(TUYA_URL));
app.use('/api/tv', requireAuth, tvRouter(TUYA_URL));
app.get('/api/backend-health', requireAuth, async (_req, res) => {
  const gateway = process.env.TILLER_HERMES_URL ?? 'https://hermes.example.invalid';
  const [hermesHealth, homeHealth] = await Promise.all([
    checkBackend(HERMES_ENABLED ? gateway.replace(/\/$/, '') + '/health' : undefined),
    // passive=1: a health check must not mark demand and wake the bridge's
    // cloud poller for five minutes every time something probes us.
    checkBackend(TUYA_URL ? TUYA_URL.replace(/\/$/, '') + '/events?since=0&passive=1' : undefined),
  ]);
  res.json({ checkedAt: Date.now(), hermes: hermesHealth, home: homeHealth, modelExecutionVerified: false });
});
const readContextTelemetry = contextTelemetry(TUYA_URL);

/** Live home-activity feed mirrored from the bridge; demand-gated throughout. */
const homeFeedUrl = ISOLATED ? (process.env.TILLER_ISOLATED_DEVICES==='1'?'http://127.0.0.1:8663/shared':'') : TUYA_URL;
const homeWatcher = homeFeedUrl ? startHomeWatcher({ tuyaUrl: homeFeedUrl, broadcast, observe: events=>{if(personalContext)contextHome(personalContext,events);}, collect:()=>{if(!personalContext)return false;const s=personalContext.status();return !s.paused&&s.consent.home.sync;} }) : null;

app.get('/api/tuya/events', requireAuth, (req, res) => {
  if (!homeWatcher) {
    res.status(503).json({ error: 'No tuya bridge configured.' });
    return;
  }
  homeWatcher.markDemand(); // this call IS the demand signal, end to end
  const since = Number(req.query.since ?? 0) || 0;
  res.json(homeWatcher.list(since));
});

/** Telemetry passthroughs for history views and the insights prompt. */
app.get('/api/tuya/history', requireAuth, async (req, res) => {
  if (!TUYA_URL) {
    res.status(503).json({ error: 'No tuya bridge configured.' });
    return;
  }
  try {
    const hours = Number(req.query.hours ?? 24) || 24;
    const device = typeof req.query.device === 'string' ? `&device=${encodeURIComponent(req.query.device)}` : '';
    const r = await fetch(`${TUYA_URL}/history?hours=${hours}${device}`, {
      signal: AbortSignal.timeout(15_000),
    });
    res.status(r.status).json(await r.json());
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

app.get('/api/tuya/stats', requireAuth, async (req, res) => {
  if (!TUYA_URL) {
    res.status(503).json({ error: 'No tuya bridge configured.' });
    return;
  }
  try {
    const days = Number(req.query.days ?? 7) || 7;
    const r = await fetch(`${TUYA_URL}/stats?days=${days}`, {
      signal: AbortSignal.timeout(30_000),
    });
    res.status(r.status).json(await r.json());
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

/** Fresh single-device status — the verify read after a command (the
    snapshot is a 60s cache and must never be a toggle's truth source). */
app.get('/api/tuya/shadow/:deviceId', requireShadowAuth, async (req, res) => {
  const deviceId = String(req.params.deviceId ?? '');
  if (!TUYA_URL) {
    res.status(503).json({ error: 'No tuya bridge configured.' });
    return;
  }
  if (!/^[a-z0-9]{20,25}$/.test(deviceId)) {
    res.status(400).json({ error: 'bad device' });
    return;
  }
  // LAN first: fresh, ~0.25s/gang, zero cloud quota.
  try {
    const lan = await lanShadow(deviceId);
    if (lan) {
      res.json({ device_id: deviceId, status: lan, via: 'lan' });
      return;
    }
  } catch {
    /* LAN hiccup — the bridge snapshot below */
  }
  // The bridge's own per-device read comes next, ahead of its inventory
  // snapshot. This route is the verify read after a command, so it has to answer
  // with an observation NEWER than the write: the bridge drops its cache entry
  // when it applies a command and its shadow is LAN-backed and quota-free, so
  // this is a current read. The inventory snapshot below is a cached list — it
  // can still show the pre-write state, which reads as a failed command and
  // makes a client retry a switch that already moved.
  let bridgeAnswer: { status: number; body: unknown } | undefined;
  try {
    const r = await fetch(`${TUYA_URL}/shadow/${deviceId}`, {
      signal: AbortSignal.timeout(15_000),
    });
    const body: any = await r.json().catch(() => ({}));
    bridgeAnswer = { status: r.status, body };
    const status = body?.status;
    // The bridge reports a dark device as status {error, reason}: that is a
    // failed read, not a status to verify a command against.
    if (status && typeof status === 'object' && typeof status.error === 'string') {
      bridgeAnswer = { status: 502, body: { error: status.error, reason: status.reason ?? null } };
    } else if (r.ok && !body?.error && status && typeof status === 'object' && Object.keys(status).length) {
      res.json({ device_id: deviceId, status, via: 'bridge' });
      return;
    }
  } catch (err) {
    bridgeAnswer = { status: 502, body: { error: (err as Error).message } };
  }
  // Last local resort: the bridge's inventory snapshot keeps a tile answering
  // when the device itself is unreachable, but it is not a verification read.
  try {
    const device = ((await refreshDevices()).devices as any[]).find(row => row?.id === deviceId);
    const status = device?.status;
    if (status && typeof status === 'object' && Object.keys(status).length) {
      // Always 'snapshot': the row's own `source` says where the snapshot got it,
      // but this answer is the inventory read either way. Reporting 'lan' here
      // would make a cached read indistinguishable from the fresh per-device
      // one above, which is exactly what a verify-after-write must not be.
      res.json({ device_id: deviceId, status, via: 'snapshot' });
      return;
    }
  } catch {
    /* no snapshot yet — the bridge's own answer is all that is left */
  }
  // Whatever the bridge said is more specific than a generic failure: a device
  // outside the LAN's reach reports that here.
  if (bridgeAnswer) { res.status(bridgeAnswer.status).json(bridgeAnswer.body); return; }
  res.status(502).json({ error: 'No status for this device.' });
});

// The bridge snapshot plus LAN enrichment takes ~10 s. Serve the last answer
// at once and refresh behind it; a tile a minute old beats a blank sheet.
const DEVICES_FRESH_MS = 60_000;
const DEVICES_STALE_MS = 10 * 60_000;
type DeviceSnapshot = { devices: any[]; observedAt: number; home?: { lan: unknown } };
let devicesCache: { at: number; body: DeviceSnapshot } | null = null;
let devicesRefresh: Promise<DeviceSnapshot> | null = null;

async function fetchDevicesSnapshot(): Promise<DeviceSnapshot> {
  const r = await fetch(`${TUYA_URL}/snapshot`, { signal: AbortSignal.timeout(30_000) });
  const body = (await r.json()) as { devices?: any[]; error?: string; observed_at?: unknown; stale?: unknown; lan?: unknown };
  if (!r.ok) throw new Error(body?.error ?? `Home bridge → ${r.status}`);
  if (!Array.isArray(body.devices)) throw new Error('Home bridge returned no device snapshot.');
  assertFreshHomeSnapshot(body);
  // A bridge that cannot reach the hub is not the end of the story when this
  // helm has its own LAN path (the laptop at home): patch what it can see.
  await lanEnrichSnapshot(body.devices);
  const context = await readContextTelemetry();
  const ranked: DeviceSnapshot = { devices: rankDevices(body.devices, context.stats, context.events), observedAt: Math.trunc(Number(body.observed_at) * 1000) };
  // House-level health (docs/ops/DEVICES-API.md): why the house is dark, once.
  if (body.lan && typeof body.lan === 'object') ranked.home = { lan: body.lan };
  devicesCache = { at: Date.now(), body: ranked };
  return ranked;
}

function refreshDevices(): Promise<DeviceSnapshot> {
  if (!devicesRefresh) {
    devicesRefresh = fetchDevicesSnapshot().finally(() => { devicesRefresh = null; });
  }
  return devicesRefresh;
}

app.get('/api/tuya/devices', requireAuth, async (req, res) => {
  if (!TUYA_URL) {
    res.status(503).json({ error: 'No tuya bridge configured.' });
    return;
  }
  const age = devicesCache ? Date.now() - devicesCache.at : Infinity;
  if (devicesCache && age < DEVICES_STALE_MS && req.query.fresh !== '1') {
    if (age > DEVICES_FRESH_MS) void refreshDevices().catch(() => {});
    res.json({ ...devicesCache.body, cachedMs: age });
    return;
  }
  try {
    res.json(await refreshDevices());
  } catch (err) {
    if (devicesCache) { res.json({ ...devicesCache.body, cachedMs: age, stale: true }); return; }
    res.status(502).json({ error: (err as Error).message });
  }
});

// Identical commands that overlap (double-tap, client retry) share one
// physical write and one cloud call instead of burning quota twice.
const tuyaInFlight = new Map<string, Promise<{ status: number; body: unknown }>>();

/** Record a write we made over our own LAN path, so the bridge can attribute
 * the report it sees to us rather than to a person at the switch. */
async function noteLanCommand(deviceId: string, code: string): Promise<void> {
  if (!TUYA_URL) return;
  try {
    await fetch(`${TUYA_URL}/note`, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_id: deviceId, code }),
      signal: AbortSignal.timeout(4_000) });
  } catch { /* attribution degrades to "physical"; the write already happened */ }
}

async function tuyaCommand(deviceId: string, code: string, value: unknown): Promise<{ status: number; body: unknown }> {
  // LAN first (verified write, ~1s, zero quota); cloud on miss or failure.
  try {
    if (await lanCommand(deviceId, code, value)) {
      // The bridge sees a LAN report and, knowing nothing about our write,
      // would call it a hand on the wall. Tell it, without making the command
      // wait: a lost note costs an attribution, not the switch.
      void noteLanCommand(deviceId, code);
      return { status: 200, body: { device_id: deviceId, code, value, ok: true, via: 'lan' } };
    }
  } catch {
    /* LAN hiccup — the bridge below */
  }
  const r = await fetch(`${TUYA_URL}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // The CLI's cloud set can take >20s when the socks egress flaps — a
    // timeout shorter than that turns every slow success into a phone error.
    signal: AbortSignal.timeout(35_000),
    body: JSON.stringify({ device_id: deviceId, code, value }),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

app.post('/api/tuya/command', requireAuth, async (req, res) => {
  if (!TUYA_URL) {
    res.status(503).json({ error: 'No tuya bridge configured.' });
    return;
  }
  const deviceId = String(req.body?.device_id ?? '');
  const code = String(req.body?.code ?? '');
  const value = req.body?.value;
  const key = `${deviceId}\u0000${code}\u0000${JSON.stringify(value ?? null)}`;
  let job = tuyaInFlight.get(key);
  if (!job) {
    const started = tuyaCommand(deviceId, code, value);
    job = started;
    tuyaInFlight.set(key, started);
    // Keep the settled result briefly so an immediate repeat coalesces too.
    void started.finally(() => {
      setTimeout(() => { if (tuyaInFlight.get(key) === started) tuyaInFlight.delete(key); }, 1200).unref();
    }).catch(() => {});
  }
  try {
    const { status, body } = await job;
    res.status(status).json(body);
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

// ---------------------------------------------------------------- actions

/** Automatable actions for Routines shortcuts, Tasker, tiles and SmartThings (actionRoutes.ts). Owner-only: not on the isolation allowlist. */
const sessionRequest = (req: Request): boolean => { const token = presentedToken(req); return Boolean(token && sessionValid(token)); };
const actionService = registerActionRoutes(app, {
  stateDir: process.env.TILLER_STATE_DIR ?? '.',
  signingSecret: TOKEN,
  isSession: sessionRequest,
  bearer: req => presentedToken(req),
  executors: {
    tuya: TUYA_URL ? tuyaCommand : null,
    gate: ISOLATED ? null : openGate,
    bridgeUrl: TUYA_URL,
    goodbyeCommand: GOODBYE,
    devices: TUYA_URL ? () => devicesCache && Date.now() - devicesCache.at < DEVICES_STALE_MS ? Promise.resolve(devicesCache.body) : refreshDevices() : null,
    notify: payload => { void notifyAll(payload); },
    trackedLocation: () => automations?.latestLocation() ?? null,
  },
});
/** SmartThings ST Schema connector (smartthings.ts): opt-in with TILLER_SMARTTHINGS=1, owner helm only. */
if (process.env.TILLER_SMARTTHINGS === '1' && !ISOLATED) registerSmartThings(app, {
  stateDir: process.env.TILLER_STATE_DIR ?? '.',
  service: actionService,
  isSession: sessionRequest,
  publicUrl: req => process.env.TILLER_PUBLIC_URL?.trim() || `https://${String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim()}`,
  onHomeEvents: listener => { bus.on('event', (event: StoredEvent) => { if (event.method === 'tiller/home/events') listener((event.params as { events?: HomeEvent[] })?.events ?? []); }); },
});

// ----------------------------------------------------------------- unfurl

/** A http(s) URL from the query, or null. */
function unfurlTarget(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Link-preview metadata (unfurl.ts): oEmbed or the page's head, cached, SSRF-guarded. */
app.get('/api/unfurl', requireAuth, async (req, res) => {
  const url = unfurlTarget(req.query.url);
  if (!url) {
    res.status(400).json({ error: 'Expected a http(s) url.' });
    return;
  }
  res.set('Cache-Control', 'private, max-age=600');
  res.json(await unfurlCached(url));
});

/** A preview's image or favicon, fetched by the helm (the phone has no internet image loader of its own). */
app.get('/api/unfurl/image', requireAuth, async (req, res) => {
  const url = unfurlTarget(req.query.url);
  if (!url) {
    res.status(400).json({ error: 'Expected a http(s) url.' });
    return;
  }
  const image = await proxiedImage(url);
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' });
  if (!image) {
    res.status(404).json({ error: 'No image there.' });
    return;
  }
  res.set('Cache-Control', 'private, max-age=86400');
  res.type(image.type);
  res.send(image.bytes);
});

// ----------------------------------------------------------------- studio
const workspaceVideoJobs=ISOLATED?undefined:new VideoJobs(path.join(process.env.TILLER_STATE_DIR??'.','video-jobs.json'),PROXY_URL+'/v1');

app.post('/api/gen/image', requireAuth, async (req, res) => {
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
  if (!prompt) {
    res.status(400).json({ error: 'Expected { prompt }' });
    return;
  }
  try {
    res.json(await workspaceImage(prompt, req.body?.model, uploads, PROXY_URL));
  } catch (err) {
    res.status(err instanceof GenerationError?err.status:502).json({error:err instanceof GenerationError?err.message:'Image generation unavailable.'});
  }
});

/** Plain-language activity lines for tool calls (presentation only; cached by content). */
const toolNarrator = new ToolNarrator(PROXY_URL);
app.post('/api/tools/narrate', requireAuth, async (req, res) => {
  const items = narrationInputs(req.body);
  if (!items) { res.status(400).json({ error: 'Send 1-12 tool items with id and type.' }); return; }
  res.set('Cache-Control', 'no-store').json({ narration: await toolNarrator.narrate(items) });
});

app.post('/api/gen/speech', requireAuth, async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text : '';
  if ((req.body?.model !== undefined && req.body.model !== 'sonic-2') || req.body?.voice !== undefined) {
    res.status(400).json({ error: 'Read-aloud currently supports Sonic 2 with its default voice.' });
    return;
  }
  try {
    res.json(await workspaceSpeech(PROXY_URL, text, uploads));
  } catch (err) {
    res.status(err instanceof SpeechError ? err.status : 502).json({ error: err instanceof SpeechError ? err.message : 'Read-aloud unavailable. Please try again later.' });
  }
});

app.post('/api/gen/video', requireAuth, async (req, res) => {
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
  if (!prompt) {
    res.status(400).json({ error: 'Expected { prompt }' });
    return;
  }
  try {
    res.json(await workspaceVideo(PROXY_URL, prompt, req.body?.model, req.body?.image, fetch, workspaceVideoJobs));
  } catch (err) {
    res.status(err instanceof GenerationError?err.status:502).json({error:err instanceof GenerationError?err.message:'Video generation unavailable; no model fallback was used.'});
  }
});

app.get('/api/gen/video/:taskId', requireAuth, async (req, res) => {
  try {
    res.json(await workspaceVideoPoll(PROXY_URL, String(req.params.taskId), uploads, fetch, workspaceVideoJobs));
  } catch (err) {
    res.status(err instanceof GenerationError?err.status:502).json({error:err instanceof GenerationError?err.message:'Video status unavailable.'});
  }
});

/**
 * STT uses the exact caller selection or the first configured default.
 * Remaining legacy chain entries are catalogue choices, never substitutes.
 */
const STT_CHAIN = (process.env.TILLER_STT_CHAIN ?? 'whisper-large-v3')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

app.post('/api/music/recognize', requireAuth, express.raw({ type: () => true, limit: '2mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) { res.status(400).json({error:'Record a music clip first.'}); return; }
  try { res.json(await (ISOLATED ? recognizeMusic(PROXY_URL, req.body) : recognizeOwnerMusic(req.body))); }
  catch { res.status(503).json({error:'Music recognition unavailable. Try again later.'}); }
});

function sttCatalogue(): string[] {
  if (ISOLATED) return [...PRIVATE_STT_MODELS];
  const fromProxy = (proxyModels?.data ?? [])
    .map((model) => model.id)
    .filter((id) => /whisper|\bstt\b|transcribe/i.test(id));
  return [...new Set([...STT_CHAIN, ...fromProxy])];
}

app.get('/api/studio/stt-models', requireAuth, (_req, res) => {
  res.json({ models: sttCatalogue(), default: ISOLATED ? PRIVATE_STT_MODELS[0] : STT_CHAIN[0] });
});

app.post(
  '/api/stt',
  requireAuth,
  express.raw({ type: () => true, limit: '30mb' }),
  async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'Empty audio.' });
      return;
    }
    const name = typeof req.query.name === 'string' ? req.query.name : 'audio.webm';
    const model = typeof req.query.model === 'string' && req.query.model.trim()
      ? req.query.model.trim() : (ISOLATED ? PRIVATE_STT_MODELS[0] : STT_CHAIN[0]);
    if (!model) { res.status(503).json({ error: 'No transcription model configured.' }); return; }
    if (ISOLATED && !privateSttModelAllowed(model)) {
      res.status(400).json({ error: 'Choose a supported transcription model.', model }); return;
    }
    try {
      const language = typeof req.query.language === 'string' ? req.query.language : undefined;
      if (language && !/^[a-z]{2,3}$/.test(language)) { res.status(400).json({ error: 'Invalid speech language.' }); return; }
      const result = await transcribe(PROXY_URL, req.body, name, model, language);
      res.json({ ...result, model });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message, model });
    }
  },
);

/** Resolve one exact reflection model. The first legacy chain entry is accepted
 * for compatibility, but later entries are never silent substitutes. */
export function configuredReflectModel(
  env: {
    TILLER_REFLECT_MODEL?: string;
    TILLER_REFLECT_CHAIN?: string;
    /** Accepted for compatibility but deliberately never used as a fallback. */
    TILLER_DEFAULT_MODEL?: string;
  },
): string | null {
  const explicit = env.TILLER_REFLECT_MODEL?.trim();
  if (explicit) return explicit;
  const legacyHead = env.TILLER_REFLECT_CHAIN
    ?.split(',')
    .map((entry) => entry.trim())
    .find(Boolean);
  return legacyHead ?? null;
}

const REFLECT_MODEL = configuredReflectModel(process.env);

async function reflectModel(): Promise<string | null> {
  return ISOLATED ? hermesDefaultModel() : REFLECT_MODEL;
}

/**
 * Reflection presets live server-side so both clients stay dumb and a new
 * preset is one entry here. `prompt` is prepended to the raw transcript.
 */
const REFLECT_SHARED =
  `I'm sharing an auto-generated transcript of a phone call I took part in
(machine-transcribed — expect some noise, and speaker labels may be missing).

Answer in the language the call was held in. Don't run any tools — work from the transcript alone.
`;

const REFLECT_PRESETS = [
  {
    id: 'full',
    label: 'full reflection',
    prompt: `${REFLECT_SHARED}
Reflect on it for me from every angle:

1. **The call in one breath** — what happened, in 2-3 sentences.
2. **Timeline** — the beats of the conversation, in order.
3. **What each side wanted** — stated goals vs what was implied between the lines.
4. **Hard facts** — every commitment, number, date, name and deadline mentioned, and who owns each one.
5. **The other side** — tone, tactics, pressure points, what they may be holding back, and what they likely think I want.
6. **Me** — what I did well, what I missed, where I was unclear or conceded more than I needed to.
7. **Risks & red flags** — anything I should be careful about.
8. **Next moves** — concrete recommendations, plus a short draft follow-up message I could send.

--- TRANSCRIPT ---
`,
  },
  {
    id: 'summary',
    label: 'quick summary',
    prompt: `${REFLECT_SHARED}
Give me only:
1. **The call in one breath** — 2-3 sentences.
2. **Hard facts** — every commitment, number, date, name and deadline, and who owns each one.

--- TRANSCRIPT ---
`,
  },
  {
    id: 'actions',
    label: 'action items',
    prompt: `${REFLECT_SHARED}
Extract only the actionable outcome as a checklist:
- [ ] each commitment/task, its owner, and its deadline
Then **Next moves** — what I should do first, in order.

--- TRANSCRIPT ---
`,
  },
  {
    id: 'reminders',
    label: 'reminders',
    prompt: `${REFLECT_SHARED}
Extract everything I need to remember or follow up on, as dated reminder lines I can
paste into a reminders app — one per line, format: "<date or relative day> — <thing>".
Include implied follow-ups (e.g. "they said call back next week").

--- TRANSCRIPT ---
`,
  },
];

/**
 * Home insights — a week of telemetry aggregates packed into a prompt the
 * client opens as a farmproxy-pinned thread. The analysis is the model's job;
 * the numbers are computed bridge-side (see /stats).
 */
app.get('/api/studio/home-insights', requireAuth, async (req, res) => {
  if (!TUYA_URL) {
    res.status(503).json({ error: 'No tuya bridge configured.' });
    return;
  }
  try {
    const days = Number(req.query.days ?? 7) || 7;
    const statsRes = await fetch(`${TUYA_URL}/stats?days=${days}`, {
      signal: AbortSignal.timeout(30_000),
    });
    const stats = await statsRes.json();
    const historyRes = await fetch(`${TUYA_URL}/history?hours=48&limit=60`, {
      signal: AbortSignal.timeout(15_000),
    });
    const history = ((await historyRes.json()) as { events?: unknown[] })?.events ?? [];
    // Router/WAN telemetry (partsbox collector → hermes → bridge /router).
    // Optional: insights must still work when the feed is stale or absent.
    let router: unknown = null;
    try {
      const routerRes = await fetch(`${TUYA_URL}/router`, { signal: AbortSignal.timeout(10_000) });
      const blob = (await routerRes.json()) as { ok?: boolean; router?: unknown };
      if (blob?.ok && blob.router) router = blob.router;
    } catch {
      /* insights without network data */
    }
    const prompt = `You are the household analyst for a small smart home (Tuya switches/curtains on a zigbee gateway, plus IR-controlled TV/audio/AC). Below is ${days} days of real device telemetry: per-switch aggregates (turn-on counts, seconds spent on, physical wall presses vs app/cloud commands, hour-of-day histograms of turn-ons, co-occurrence pairs within 2 minutes) and a sample of the most recent raw events.${router ? ' You also get the home NETWORK telemetry: WAN throughput aggregates and hourly timeline (Mbit/s), router uptime/reboot ledger, WAN up/down flaps, and GPON fiber optics health (healthy rx is roughly -8 to -28 dBm).' : ''}

Analyze it and give me:
1. **How the house is actually used** — the daily rhythm in plain words, per room.
2. **Automation recommendations** — concrete and implementable on this stack: device-local countdown timers (the switches support countdown_1/countdown_2), time-of-day schedules, "goodbye" scene inclusions, geofence hooks, or pairs of devices that should be linked because they co-occur. Rank by value; say exactly which device/code each applies to.
3. **Anomalies & waste** — lights burning at odd hours, unusually long on-times, devices never used physically (candidates for automation) or never used at all.
${router ? `4. **Network health** — WAN throughput rhythm vs device activity, reboots/WAN flaps (correlate with the events feed), GPON optics drift; say whether problems look ISP-side or house-side.
5` : '4'}. **What data is missing** — one short list of signals that would sharpen this (don't pad it).

Be specific and quantitative; skip generic smart-home advice. Answer in the language of these device names where natural.

AGGREGATES (JSON):
${JSON.stringify(stats)}

RECENT EVENTS (newest first, JSON):
${JSON.stringify(history)}
${router ? `
ROUTER / WAN (JSON):
${JSON.stringify(router)}
` : ''}`;
    res.json({
      prompt,
      model: await reflectModel(),
      provider: process.env.TILLER_REFLECT_PROVIDER ?? PROXY_PROVIDER,
    });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

app.get('/api/studio/reflect-presets', requireAuth, async (_req, res) => {
  res.json({
    presets: REFLECT_PRESETS,
    model: await reflectModel(),
    provider: ISOLATED ? 'hermes' : process.env.TILLER_REFLECT_PROVIDER ?? PROXY_PROVIDER,
  });
});

/**
 * Reflection with memory: builds the final prompt (preset + who the call is
 * with + what earlier calls with them said) and records the call into the
 * helm's history in one round-trip. The client then opens the pinned thread
 * and posts the threadId back for "open again later".
 */
const callHistory = new CallHistory();

// ------------------------------------------------------------ daily digest

const digests = new DigestStore(path.join(process.env.TILLER_STATE_DIR ?? '.', 'daily-digests.json'));

/** Resolves when the thread's next turn ends (any engine), or on timeout. */
function waitForTurn(threadId: string, timeoutMs: number): Promise<{ status: string; error?: string }> {
  return new Promise((resolve) => {
    const onEvent = (event: StoredEvent) => {
      if (event.method !== 'turn/completed' || (event.params as any)?.threadId !== threadId) return;
      clearTimeout(timer);
      bus.off('event', onEvent);
      const turn = (event.params as any)?.turn ?? {};
      resolve({ status: String(turn.status ?? 'unknown'), ...(turn.error?.message ? { error: String(turn.error.message) } : {}) });
    };
    const timer = setTimeout(() => { bus.off('event', onEvent); resolve({ status: 'timeout', error: 'The digest turn did not finish in time.' }); }, timeoutMs);
    bus.on('event', onEvent);
  });
}

async function lastAgentText(threadId: string): Promise<string> {
  const result: any = await dispatchRpc('thread/resume', { threadId });
  const turns: any[] = result?.thread?.turns ?? result?.turns ?? [];
  const items = turns.flatMap((turn) => turn?.items ?? []);
  const last = [...items].reverse().find((item) => item?.type === 'agentMessage' && typeof item.text === 'string');
  return last?.text ?? '';
}

/**
 * The one way an alert leaves the helm. The `tiller/notify` frame reaches
 * attached listeners — the Android away service subscribes to exactly that —
 * and web push and ntfy reach everything else. Resolves true when a channel
 * that actually raises a notification took it: a web-push or ntfy delivery, or
 * a stream that asked for `tiller/notify` by name. (A foreground tab ignores
 * the frame, so it does not count; reminders retry until something does.)
 */
async function notifyAll(payload: {
  title: string; body: string; tag: string; threadId?: string; actions?: string[];
  /** `turn` for a turn card; `session` when a watched laptop/terminal session finished (the phone files it apart). */
  kind?: string; session?: boolean;
}): Promise<boolean> {
  let listeners = 0;
  for (const subscriber of subscribers.values()) if (subscriber.only?.has('tiller/notify')) listeners++;
  broadcast('tiller/notify', { ...payload, actions: payload.actions ?? [], ts: Date.now() });
  const pushed = await pushAll({ title: payload.title, body: payload.body, tag: payload.tag, ...(payload.threadId ? { threadId: payload.threadId } : {}) })
    .catch((error: unknown) => { console.error(`[notify] push failed: ${(error as Error).message}`); return 0; });
  return listeners > 0 || pushed > 0;
}

/** Each action has its own ordinary Hermes chat, with the usual tools, approvals and notifications. */
async function executeAutomation(...[rule, run, link]: Parameters<ExecuteAutomation>): ReturnType<ExecuteAutomation> {
  requireHermesGateway(HERMES_ENABLED);
  const thread = await deployGate.run(() => hermes.startThread());
  link(thread.id);
  await hermes.rename(thread.id, ('Automation: ' + rule.name).slice(0, 120)).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onEvent: ((event: StoredEvent) => void) | undefined;
  const finished = new Promise<{ status: 'completed' | 'failed' | 'unknown'; error?: string }>(resolve => {
    onEvent = event => {
      if (event.method !== 'turn/completed' || (event.params as any)?.threadId !== thread.id) return;
      const turn = (event.params as any).turn;
      resolve({ status: turn?.status === 'completed' ? 'completed' : 'failed', ...(turn?.error?.message ? { error: String(turn.error.message) } : {}) });
    };
    bus.on('event', onEvent);
    timer = setTimeout(() => resolve({ status: 'unknown', error: 'Completion was not confirmed within 30 minutes. Open the chat to check; the action was not retried.' }), 30*60_000);
    timer.unref();
  });
  try {
    await deployGate.run(() => hermes.startTurn(thread.id, run.instruction, 'automation-' + run.id, undefined, {
      surfaceInstructions: 'This is a scheduled phone automation explicitly created by the owner. Its condition just became true. '
        + 'Carry out only the saved instruction in the user message using your normal tools. Do not recreate, schedule or modify the automation itself. '
        + 'Use normal approval or clarification tools if execution needs input, and report the actual result. '
        + 'Automation metadata: ' + JSON.stringify({ name: rule.name, condition: rule.when, deviceId: rule.deviceId, triggeredAt: new Date(run.at).toISOString() }),
    }));
    return await finished;
  } finally {
    if (timer) clearTimeout(timer);
    if (onEvent) bus.off('event', onEvent);
  }
}

/**
 * The phone posts the day's transcripts + SMS; the helm answers 202 at once
 * and runs the reflection in the background, notifying with the digest's own
 * SUMMARY line when done (or with the failure). Not on the isolation allowlist.
 */
app.post('/api/studio/daily-digest', requireAuth, (req, res) => {
  let input: ReturnType<typeof validateDigestInput>;
  try { input = validateDigestInput(req.body); }
  catch (err) { res.status(400).json({ error: (err as Error).message }); return; }
  const requestKey=digestRequestKey(input);
  const previous=digests.findRequest(requestKey);
  if(previous) {res.status(previous.status==='completed'?200:202).json({id:previous.id,status:previous.status});return;}
  const row = digests.record({
    requestKey,
    day: input.day, status: 'running', threadId: null, model: null, summary: '',
    calls: input.calls.length, sms: input.sms.length,
    callIds: input.calls.map((c) => c.callId).filter((id): id is string => typeof id === 'string'),
  });
  const reflectModel = REFLECT_MODEL ? (REFLECT_MODEL.startsWith('tiller-proxy::') ? REFLECT_MODEL : 'tiller-proxy::' + REFLECT_MODEL) : null;
  void runDailyDigest(digests, row, input, {
    reflectModel,
    startThread: async (model) => {
      const started: any = await dispatchRpc('thread/start', { engine: 'hermes', model });
      const id = started?.thread?.id;
      if (typeof id !== 'string') throw new Error('The engine returned no thread id.');
      return id;
    },
    startTurn: (threadId, text, model) => hermes.startTurn(threadId, text, 'digest-' + randomUUID(), model, { promote: false, toolChoice: 'none' }),
    waitForTurn,
    replyText: lastAgentText,
    alternatives: (failed) => pingableAlternatives({ base: PROXY_URL, exclude: [failed], mode: 'plain' }),
    attachCall: (callId, threadId) => { callHistory.attachThread(callId, threadId); },
    notify: notifyAll,
    log: (line) => console.log(line),
  }).catch((err) => {
    // A thrown waiter/storage adapter must not strand a running receipt.
    if(digests.get(row.id)?.status==='running')digests.update(row.id,{status:'failed',error:'Analysis interrupted. Retry the saved digest.'});
    console.error('[digest] crashed:', (err as Error).message);
  });
  res.status(202).json({ id: row.id, status: row.status });
});

app.get('/api/studio/daily-digests', requireAuth, (_req, res) => {
  res.json({ digests: digests.list() });
});

app.post('/api/studio/reflect-prepare', requireAuth, async (req, res) => {
  const transcript = String(req.body?.transcript ?? '').trim();
  if (!transcript || transcript.length>100000) {
    res.status(400).json({ error: 'Expected a transcript of 1–100,000 characters.' });
    return;
  }
  const contact = String(req.body?.contact ?? '').trim().slice(0,200);
  const presetId = String(req.body?.preset ?? 'full');
  const preset = REFLECT_PRESETS.find((p) => p.id === presetId) ?? REFLECT_PRESETS[0];

  const prior = contact ? callHistory.prior(contact) : [];
  const priorBlock = prior.length
    ? `\nEARLIER CALLS WITH ${contact} (your memory of this relationship — newest last; use it for continuity, follow-ups and broken promises):\n${prior
        .map((row) => `- ${new Date(row.ts).toISOString().slice(0, 10)} [${row.preset}]: ${row.excerpt}`)
        .join('\n')}\n`
    : '';
  const contactBlock = contact ? `\nCONTACT: this call is with "${contact}".\n` : '';
  const prompt = preset.prompt.replace(
    '--- TRANSCRIPT ---',
    `${contactBlock}${priorBlock}--- TRANSCRIPT ---`,
  );

  const row = callHistory.record({
    contact: contact || 'unknown',
    file: path.basename(String(req.body?.file ?? '')).slice(0,250),
    preset: preset.id,
    model: await reflectModel(),
    threadId: null,
    excerpt: transcript,
  });

  res.json({
    prompt: prompt + transcript,
    model: row.model,
    provider: ISOLATED ? 'hermes' : process.env.TILLER_REFLECT_PROVIDER ?? PROXY_PROVIDER,
    callId: row.id,
    priorCount: prior.length,
  });
});

app.get('/api/calls', requireAuth, (_req, res) => {
  res.json({ calls: callHistory.list() });
});

app.post('/api/calls/:id/thread', requireAuth, async (req, res) => {
  if(ISOLATED && (!hermes.owns(req.body?.threadId) || !await hermes.hasThread(req.body.threadId))){res.status(403).json({error:'Conversation is not in this workspace.'});return;}
  const ok = callHistory.attachThread(String(req.params.id ?? ''), String(req.body?.threadId ?? ''));
  res.json({ ok });
});

// ----------------------------------------------------------------- upload

// Owner keeps uploads forever; private workspaces keep seven days (TILLER_UPLOAD_RETENTION_DAYS overrides).
const uploads = new UploadStore(path.resolve(process.env.TILLER_STATE_DIR ?? '.', 'uploads'), Date.now, uploadRetention(process.env, ISOLATED));
hermes.attachUploads(uploads);

/**
 * The `localImage` parts of a terminal write that name a file this helm stored (anything else is
 * dropped: a terminal must never be pointed at an arbitrary path from a client). `name` is what the
 * sender called the file; the store itself keeps uuids.
 */
function terminalAttachments(parts: any[]): TerminalAttachment[] {
  const root = path.resolve(uploads.directory) + path.sep;
  return parts
    .filter((part) => part?.type === 'localImage' && typeof part.path === 'string')
    .map((part) => ({ path: path.resolve(part.path), name: typeof part.name === 'string' && part.name.trim() ? part.name.trim().slice(0, 120) : undefined }))
    .filter((a) => a.path.startsWith(root) && existsSync(a.path));
}

/** Phone camera/gallery → local file codex can read (`localImage` input). */
app.post(
  '/api/upload',
  requireAuth,
  express.raw({ type: () => true, limit: '25mb' }),
  (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name : 'shot.jpg';
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'Empty upload.' });
      return;
    }
    try {
      res.json(uploads.put(req.body, name));
    } catch (err) {
      console.error('[upload] store failed:', (err as Error).message);
      res.status(500).json({ error: 'The upload could not be stored on the helm.' });
    }
  },
);

/**
 * Prompt suggestions, learned from how this helm is actually used: the first
 * message of every recent thread, deduplicated and ranked by how often the
 * habit repeats and how recently. Recomputed per request — it keeps changing
 * as usage does.
 */
app.get('/api/suggestions', requireAuth, async (_req, res) => {
  try {
    // Bound the indexing leg: local history remains useful while Codex warms.
    const bounded = async <T,>(work: Promise<T>, fallback: T): Promise<T> => {
      let timer: ReturnType<typeof setTimeout>;
      try { return await Promise.race([work.catch(() => fallback), new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), 2500); })]); }
      finally { clearTimeout(timer!); }
    };
    const [codexRows, hermesRows] = await Promise.all([
      bounded(codexThreadList({ pageSize: 120 }) as Promise<{ data?: any[] }>, { data: loadCodexThreadCache() as any[] }),
      HERMES_ENABLED ? bounded(hermes.listThreads(), []) : [],
    ]);
    res.json({ suggestions: rankSuggestions([
      ...(codexRows.data ?? []), ...(CLAUDE_ENABLED ? claude.listThreads() : []), ...hermesRows,
    ]) });
  } catch {
    res.json({ suggestions: [] });
  }
});

/**
 * Explicit isolated completion checks. Latency includes engine startup and
 * response time; a catalogue or health response alone is never a pass.
 */
let activeModelProbes = 0;
app.post('/api/ping', requireAuth, async (req, res) => {
  const id = typeof req.body?.id === 'string' ? req.body.id : '';
  const provider = req.body?.provider ?? null;
  if (ISOLATED && (provider !== 'hermes' || !(id === 'hermes-agent' || id === hermesDefaultModel() ||
      (process.env.TILLER_ISOLATED_FULL_MODELS === '1' && id.startsWith('tiller-proxy::'))))) {
    res.status(403).json({ error: 'Only private Hermes model checks are available.' }); return;
  }
  if (!id || id.length > 200 || id.startsWith('-') || /[\s\x00-\x1f]/.test(id)) {
    res.status(400).json({ error: 'Expected { id, provider? }' });
    return;
  }
  if (provider === 'hermes') {
    if (!HERMES_ENABLED) { res.json({ ok: false, ms: null, error: 'Hermes is not configured' }); return; }
    if (activeModelProbes >= 3) { res.status(429).json({ error: 'Three model checks are already running' }); return; }
    activeModelProbes++;
    try { res.json(await pingHermesModel(id)); }
    catch { res.status(400).json({ error: 'Invalid model probe request' }); }
    finally { activeModelProbes--; }
    return;
  }
  if (!provider || provider === 'claude') {
    if (activeModelProbes >= 3) { res.status(429).json({ error: 'Three model checks are already running' }); return; }
    activeModelProbes++;
    try { res.json(await pingCodingModel(provider === 'claude' ? 'claude' : 'codex', id)); }
    catch { res.json({ ok: false, ms: null, error: 'Engine check could not start' }); }
    finally { activeModelProbes--; }
    return;
  }
  if (!PROXY_URL) {
    res.json({ ok: false, ms: null, error: 'Proxy is not configured' });
    return;
  }
  const started = Date.now();
  try {
    const response = await fetch(`${PROXY_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        model: id,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
    });
    const ms = Date.now() - started;
    if (response.ok) {
      res.json({ ok: true, ms });
    } else {
      const detail = (await response.text().catch(() => '')).slice(0, 160);
      res.json({ ok: false, ms, error: `${response.status} ${detail}` });
    }
  } catch (err) {
    res.json({ ok: false, ms: Date.now() - started, error: (err as Error).message });
  }
});

/**
 * The laptop's share of a prompt list. A laptop that does not answer in time
 * is served from what it last said (kept current by its event stream), with
 * `partial` set: a list missing laptop prompts must not make a client drop
 * cards that are still waiting there.
 */
async function laptopPrompts(kind: 'approvals' | 'clarifies'): Promise<{ rows: any[]; partial: boolean }> {
  if (!laptop) return { rows: [], partial: false };
  return laptop.promptList(kind);
}

/** A laptop's own verdict travels back as is (a gone question is a 404 here too; offline is a 503). */
function laptopAnswerFailed(res: Response, err: unknown): void {
  const { status, body } = errorResponse(err);
  res.status(status).json(body);
}

app.get('/api/approvals', requireAuth, async (_req, res) => {
  const remote = await laptopPrompts('approvals');
  res.json({ approvals: [...codex.listApprovals(), ...claude.listApprovals(), ...hermes.listApprovals(), ...remote.rows], ...(remote.partial ? { partial: true } : {}) });
});

/** Pending clarifying questions — hermes clarify tool, claude AskUserQuestion,
 * codex requestUserInput, and questions live terminal sessions are parked on. */
app.get('/api/clarifies', requireAuth, async (_req, res) => {
  const remote = await laptopPrompts('clarifies');
  res.json({
    clarifies: [...hermes.listClarifies(), ...claude.listClarifies(), ...codex.listClarifies(), ...liveQuestions.list(), ...remote.rows],
    ...(remote.partial ? { partial: true } : {}),
  });
});

app.post('/api/clarifies/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (laptop && localPromptId(id) !== null) {
    try { res.json(await laptop.answer('clarifies', id, req.body, uploads)); }
    catch (err) { laptopAnswerFailed(res, err); }
    return;
  }
  if (liveQuestions.owns(id)) {
    // A live terminal's question: answered by typing into that terminal (liveQuestions.ts).
    let prepared: ReturnType<typeof clarifyInput>;
    try { prepared = clarifyInput(typeof req.body?.answer === 'string' ? req.body.answer : '', req.body?.attachments, uploads); }
    catch (err) { res.status(400).json({ error: (err as Error).message }); return; }
    try {
      res.json({ ok: true, ...(await liveQuestions.answer(id, liveAnswerText(prepared.text, prepared.paths))) });
    } catch (err) {
      const { status, body } = errorResponse(err);
      res.status(status).json(body);
    }
    return;
  }
  const answer = typeof req.body?.answer === 'string' ? req.body.answer : '';
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'Expected a clarify id.' });
    return;
  }
  if (!hermes.ownsClarify(id) && !claude.ownsClarify(id) && !codex.ownsClarify(id)) {
    res.status(404).json({ error: 'That question is gone.' });
    return;
  }
  let prepared: ReturnType<typeof clarifyInput>;
  try { prepared = clarifyInput(answer, req.body?.attachments, uploads); }
  catch (err) { res.status(400).json({ error: (err as Error).message }); return; }
  try {
    if (hermes.ownsClarify(id)) await hermes.resolveClarify(id, await prepareHermesInput(prepared.input, uploads));
    else if (claude.ownsClarify(id)) claude.resolveClarify(id, localClarifyAnswer(prepared.text, prepared.paths));
    else if (codex.ownsClarify(id)) codex.resolveClarify(id, localClarifyAnswer(prepared.text, prepared.paths));
    else {
      res.status(404).json({ error: 'That question is gone.' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(409).json({ error: (err as Error).message });
  }
});

app.post('/api/approvals/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (laptop && localPromptId(id) !== null) {
    try { res.json(await laptop.answer('approvals', id, req.body, uploads)); }
    catch (err) { laptopAnswerFailed(res, err); }
    return;
  }
  const decision = typeof req.body?.decision === 'string' ? req.body.decision : '';
  if (!Number.isInteger(id) || !decision) {
    res.status(400).json({ error: 'Expected an approval id and a decision.' });
    return;
  }
  // A filled-in MCP elicitation form, from a client that renders one; the
  // engines fall back to the form's own defaults without it.
  const raw = req.body?.content;
  const content = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  try {
    if (claude.ownsApproval(id)) claude.resolveApproval(id, decision, content);
    else if (hermes.ownsApproval(id)) await hermes.resolveApproval(id, decision);
    else codex.resolveApproval(id, decision, content);
    res.json({ ok: true });
  } catch (err) {
    res.status(409).json({ error: (err as Error).message });
  }
});

/** Named, so a client can watch for it: browsers never surface SSE comments,
 * so a stream that silently died looked the same as a quiet one. */
const SSE_PING_MS = 20_000;

/**
 * Live event stream. Browsers reconnect on their own and send `Last-Event-ID`,
 * so we replay anything the client missed rather than leaving a hole.
 *
 * - `ready` carries this process's `bootId`, and `resync: true` when the replay
 *   cannot be trusted: sequence numbers restart at 0 with every boot, so an id
 *   from before a restart is "ahead" and would skip everything; an id older
 *   than the replay window has lost events; `?bootId=` names another boot.
 *   Either way nothing is replayed and the client re-reads — except that a
 *   stream asking only for alert-class methods still gets the alerts the
 *   separate alert window holds (eventReplay.ts), resync or not.
 * - `?only=a,b` delivers just those methods (`ready` and `ping` always), for
 *   background listeners; such a stream, and `?bg=1`, is not presence.
 * - `ping` carries an `id`: the stream's position, so a filtered cursor moves.
 */
app.get('/api/events', requireAuth, (req, res) => {
  if (laptop && req.headers['x-tiller-laptop-hop']) {
    res.status(508).json({ error: 'Laptop bridge points back to a bridge server.' }); return;
  }
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const requested = typeof req.query.only === 'string'
    ? req.query.only.split(',').map((method) => method.trim()).filter(Boolean).slice(0, 32)
    : [];
  const subscriber: Subscriber = {
    only: requested.length ? new Set(requested) : null,
    present: !requested.length && req.query.bg !== '1',
    presence: presence.open(req.query as Record<string, unknown>, !requested.length && req.query.bg !== '1'),
  };

  const lastSeen = Number(req.headers['last-event-id'] ?? req.query.lastEventId ?? 0);
  // A client that remembers the boot it last saw (`?bootId=`) also catches the
  // restart whose new sequence has already overtaken its old id.
  const boot = typeof req.query.bootId !== 'string' ? 'unknown' : req.query.bootId === BOOT_ID ? 'this' : 'other';
  // An alert-only stream (the away listener) replays from the separate alert window.
  const { events: missed, resync } = replay.replay({ lastSeen, boot, only: subscriber.only });
  for (const event of missed) res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);

  res.write(`event: ready\ndata: ${JSON.stringify({ seq: replay.seq, bootId: BOOT_ID, ...(resync ? { resync: true } : {}) })}\n\n`);
  subscribers.set(res, subscriber);

  // The id is where this stream stands: every event it asked for up to that seq
  // was written before the ping. A filtered stream otherwise only moved its
  // cursor on the rare frame it receives, and fell behind every replay window.
  const heartbeat = setInterval(() => sseWrite(res, `event: ping\nid: ${replay.seq}\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`), SSE_PING_MS);
  const close = () => {
    clearInterval(heartbeat);
    subscribers.delete(res);
  };
  req.on('close', close);
  req.on('aborted', close);
});

/** A stream's client says whether its owner can see it (presence.ts). */
app.post('/api/presence', requireAuth, presenceRoute(presence));
/** Asked by the VPS helm over the laptop bridge: is the owner at this machine right now? */
app.get('/api/desk/presence', requireAuth, async (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ inUse: await deskInUse() });
});

desktop.routes(app);

// Every API path that reached here has no route. Answer as an API — the web
// app's catch-all below used to answer index.html with a 200, so a probe of a
// missing endpoint (`/api/health`) "passed" however broken the helm was.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'No such API endpoint.', code: 'not_found', retryable: false });
});

if (PRODUCTION) {
  const dist = path.join(ROOT, 'dist');
  // APK publication is explicit; otherwise enrollment's cookie protects it.
  // `app.use` covers HEAD too; a bare `app.get` let HEAD fall through to static.
  // Guard on the decoded, normalised path: `app.use('/tiller-native.apk')`
  // matched the raw URL while serve-static decoded it, so `%2E` or `//`
  // variants skipped the cookie check. Both channels' APKs (nativeFeed.ts).
  if (process.env.TILLER_PUBLIC_APK !== '1') {
    app.use((req, res, next) => {
      let decoded: string;
      try { decoded = path.posix.normalize(decodeURIComponent(req.path)); } catch { res.status(400).end(); return; }
      if (isNativeApkPath(decoded)) { requireAuth(req, res, next); return; }
      next();
    });
  }
  app.use('/assets', express.static(path.join(dist, 'assets'), { immutable: true, maxAge: '1y' }));
  app.use(express.static(dist, { setHeaders: res => res.setHeader('Cache-Control', 'no-cache') }));
  // `root` matters: sendFile refuses dotfile segments in an absolute path, and
  // the served release lives under ~/.local, so the old form 404'd every deep
  // link in production and logged a stack trace for each.
  app.get('*splat', (_req, res) => res.set('Cache-Control', 'no-cache').sendFile('index.html', { root: dist }, (err) => {
    if (err && !res.headersSent) res.status(503).end();
  }));
}

/**
 * Errors a route threw or passed on (Express 5 forwards rejected async
 * handlers too) answer in the API's JSON dialect rather than Express's HTML
 * page with a stack trace. An HttpError keeps its status; a body the parser
 * refused keeps its 4xx; anything else is a bug here, 500, and is logged.
 */
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) { next(err); return; }
  const answer = err instanceof HttpError || Number((err as { status?: unknown })?.status) < 500
    ? errorResponse(err)
    : { status: 500, body: { error: 'Internal error.', code: 'internal', retryable: false } };
  if (answer.status >= 500) console.error(`[http] ${req.method} ${req.path} failed:`, err instanceof Error ? err.stack ?? err.message : err);
  res.status(answer.status).json(answer.body);
});

/**
 * Hermes work no request owns. First the runs the previous process was
 * following (a deploy, a crash): their replies, approvals and questions reach
 * the backlog reconnecting clients replay, instead of being orphaned on the
 * gateway. Then the scheduled/background delivery feed. Each helm keeps its
 * delivery cursor in its own state directory, but the laptop and the VPS reach
 * one gateway and hold the same push subscriptions, so two consumers would
 * surface every delivery twice: `TILLER_HERMES_DELIVERIES=0` leaves the feed
 * to the other helm. A feed outage is one line when it starts and one when it
 * clears, not one per 10 s.
 */
export function startHermesBackground(
  engine: Pick<HermesEngine, 'pollDeliveries' | 'resumeActiveRuns'> = hermes,
  options: { enabled?: boolean; deliveries?: string; intervalMs?: number } = {},
): { polling: boolean; stop(): void } {
  if (!(options.enabled ?? HERMES_ENABLED)) return { polling: false, stop() {} };
  engine.resumeActiveRuns();
  if ((options.deliveries ?? process.env.TILLER_HERMES_DELIVERIES) === '0') {
    console.log('[hermes deliveries] off on this helm (TILLER_HERMES_DELIVERIES=0)');
    return { polling: false, stop() {} };
  }
  let fault: string | null = null;
  const timer = setInterval(() => {
    void engine.pollDeliveries().then(
      () => { if (fault) { fault = null; console.log('[hermes deliveries] poll recovered'); } },
      (error: unknown) => { const message = (error as Error)?.message ?? String(error); if (message !== fault) { fault = message; console.error(`[hermes deliveries] poll failed: ${message}`); } });
  }, options.intervalMs ?? 10_000);
  timer.unref();
  return { polling: true, stop: () => clearInterval(timer) };
}

// Importing this module for focused unit tests must not bind a port or start
// queue reconciliation. `tsx server/src/index.ts` still takes this path.
const runningAsEntryPoint =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (runningAsEntryPoint) {
  // Nothing installed these, so one stray rejection in a background poll was
  // fatal (Node's default) and took every open phone, voice call and Claude
  // child down with it. A rejection is logged loudly and the helm keeps
  // serving. A synchronous throw that reached the top leaves state unknown:
  // log it and exit, and systemd restarts a clean process.
  process.on('unhandledRejection', (reason) => {
    console.error('[process] unhandled rejection (kept running):', reason instanceof Error ? reason.stack ?? reason.message : reason);
  });
  process.on('uncaughtException', (error, origin) => {
    console.error(`[process] ${origin}, exiting for a restart:`, error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  });
  const cleanUploads = () => {
    try { uploads.cleanup(); }
    catch { console.error('[uploads] Retention cleanup failed; indexed files preserved for retry.'); }
    try { cleanupStudioOutput(); }
    catch { /* next hour */ }
  };
  cleanUploads();
  const uploadCleanupTimer = setInterval(cleanUploads, 60 * 60_000);
  uploadCleanupTimer.unref();
  const listener = process.env.TILLER_SOCKET;
  const onListening = () => {
    console.log(`Tiller listening on http://${HOST}:${PORT}`);
    // An ephemeral development key doubles as this process's pairing token.
    if (!process.env.TILLER_TOKEN) console.log(`Pairing token (this dev process only): ${TOKEN}`);
    else if (!enrollmentSecret()) console.error(`[auth] ${ENROLLMENT_UNSET}`);
    // Warm the slow proxy catalogue so the first picker open doesn't wait ~15s.
    if (PROXY_URL) void refreshProxyModels().catch(() => {});
    laptop?.start((method, params) => broadcast(method, params, true));
  };
  const server = listener ? app.listen(listener, onListening) : app.listen(PORT, HOST, onListening);
  // The voice socket is the only upgrade path this process serves besides the
  // desktop one, so the desktop adapter defers it instead of 404ing it.
  desktop.attach(server, pathname => pathname === '/api/screen/ws' || (pathname === '/api/realtime/voice' && realtime.voiceLanes.length > 0));
  realtime.attach(server);
  attachScreen(server);

  // Persisted queues are reconciled even when no browser is currently attached.
  const claudeQueueTimer = setInterval(() => void drainClaudeQueues().catch(() => {}), 1500);
  const hermesBackground = startHermesBackground();
  let shuttingDown = false;

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      laptop?.stop();
      screen?.stop();
      clearInterval(claudeQueueTimer);
      hermesBackground.stop();
      stopReminders();
      clearInterval(uploadCleanupTimer);
      homeWatcher?.stop();
      desktop.close();
      // SSE responses are deliberately long-lived. End them before asking the
      // HTTP server to close or systemd restart waits until its stop timeout.
      for (const response of subscribers.keys()) response.end();
      subscribers.clear();
      codex.dispose();
      claude.dispose();
      server.close(() => process.exit(0));
      // A half-closed mobile connection must not pin shutdown indefinitely.
      setTimeout(() => {
        server.closeAllConnections();
        process.exit(0);
      }, 2000).unref();
    });
  }
}
