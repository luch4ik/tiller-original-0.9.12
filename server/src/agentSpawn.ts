/** Spawn a fresh interactive agent session on this machine, as the app's
 * Live-drawer "+" asks. The session runs the launcher the helm's own threads
 * use (agentLauncher) inside tmux, so the registry picks it up exactly like a
 * session the owner opened by hand — and nothing more than that:
 *
 * - Its own tmux server. Every wrapper owns `agent-<wrapper>`
 *   (agent-tmux-wrap.sh, `agents spawn`): a session started on another
 *   wrapper's server takes that server's global environment (another
 *   account's CLAUDE_CONFIG_DIR, a Bedrock route), and wrapperOf() names the
 *   row after that wrapper.
 * - The agent's environment, never the helm's. A tmux server snapshots the
 *   environment of the client that starts it and hands it to every later
 *   session on it, so the client runs with the agent environment
 *   (spawnEnv()/childEnv()): no TILLER_* setting (the session-signing key
 *   above all) reaches an agent. A server an older helm started with them is
 *   scrubbed before it gets a new session.
 * - Route settings for this session only. `agent-claude` is also the server
 *   the owner's own `claude` shim uses, so the helm's account, endpoint and
 *   model pins travel as `-e` on the new session (literal, session-scoped)
 *   and never become the server's globals; stale ones another launcher left
 *   there are cleared first, as the shim itself does.
 * - A literal directory. tmux expands formats in `-c`, and `#(…)` runs a
 *   shell command.
 */
import { existsSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { agentLaunch } from './agentLauncher.js';
import { childEnv } from './childEnv.js';
import { spawnEnv } from './claude.js';

export type SpawnEngine = 'claude' | 'codex';

export type Launcher = { command: string; args: string[] };

/** Builds the agent command line; agentLauncher.agentLaunch outside tests. */
export type Launch = (engine: SpawnEngine, args: string[]) => Launcher;

export type TmuxOutcome = { status: number | null; stdout: string; stderr: string };

/** One `tmux` invocation (argv after the binary) with `env` as the client environment. */
export type TmuxRun = (args: string[], env: NodeJS.ProcessEnv) => Promise<TmuxOutcome>;

export type SpawnPlan = {
  /** argv for tmux: `-L <socket> new-session -d -s <name> -c <cwd> -- <cmd…>` */
  args: string[];
  session: string;
  socket: string;
  command: string;
  commandArgs: string[];
  cwd: string;
};

export type SpawnResult = {
  /** The thread id the inventory carries once the agent registers: a Claude
   * session is started with its id (`--session-id`); a Codex pane's id is
   * only known once it runs, so it is null. */
  id: string | null;
  session: string;
  socket: string;
  cwd: string;
};

/** Helm-spawned sessions one engine may have running at once: a retrying
 * client must not be able to start agents until the laptop runs out of memory. */
export const SPAWN_LIMIT = 6;

/** Settings, besides every ANTHROPIC_* and CLAUDE_CODE_USE_* one, that pick
 * a Claude account, provider, endpoint or model (code.claude.com/docs env-vars
 * and amazon-bedrock pages; the set agent-tmux-wrap.sh clears). A session gets
 * exactly the agent's values for these; a server's globals never supply them. */
const ROUTE_VARS = new Set([
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_OAUTH_TOKEN', 'AI_PROXY',
  'AWS_BEARER_TOKEN_BEDROCK', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE',
  'AWS_REGION', 'AWS_DEFAULT_REGION', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUD_ML_REGION', 'VERTEX_REGION',
]);

export function isRouteVar(name: string): boolean {
  return name.startsWith('ANTHROPIC_') || name.startsWith('CLAUDE_CODE_USE_') || ROUTE_VARS.has(name);
}

export class SpawnError extends Error {
  constructor(message: string, readonly status = 500) { super(message); }
}

/** The engine's own wrapper server, the one its shim and `agents spawn` use. */
export function spawnSocket(engine: SpawnEngine): string {
  return `agent-${engine}`;
}

/** tmux expands formats in `-c` (`#{…}`, `#(shell command)`); `##` is a literal `#`. */
export function tmuxLiteral(value: string): string {
  return value.replaceAll('#', '##');
}

/** Pure arg/plan builder — tests assert this shape without spawning anything.
 * `sessionEnv` becomes `-e NAME=value` (tmux takes those literally). */
export function spawnPlan(
  cwd: string,
  session: string,
  socket: string,
  launcher: Launcher,
  sessionEnv: Readonly<Record<string, string>> = {},
): SpawnPlan {
  const env = Object.entries(sessionEnv).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
  return {
    args: ['-L', socket, 'new-session', '-d', '-s', session, '-c', tmuxLiteral(cwd), ...env, '--', launcher.command, ...launcher.args],
    session,
    socket,
    command: launcher.command,
    commandArgs: launcher.args,
    cwd,
  };
}

/** A fresh session name that wrapperOf's live-tmux regex parses as `<wrapper>-<digits>`. */
export function spawnSessionName(engine: SpawnEngine, now: number = Date.now()): string {
  return `${engine}-${now}${Math.floor(Math.random() * 90 + 10)}`;
}

/** A session this helm spawned (`<engine>-<epoch ms><2 digits>`), not a
 * wrapper's own `<engine>-<HHMMSS>`. */
export function isSpawnedSession(engine: SpawnEngine, name: string): boolean {
  return name.startsWith(`${engine}-`) && /^\d{13,}$/.test(name.slice(engine.length + 1));
}

function agentEnv(engine: SpawnEngine): NodeJS.ProcessEnv {
  return engine === 'claude' ? spawnEnv() : childEnv();
}

/** The agent environment split in two: what the tmux client (and so a new
 * server's globals) may carry, and the route settings for this session alone.
 * With TILLER_CLAUDE_TRANSPORT=endpoint the session's ANTHROPIC_AUTH_TOKEN
 * rides in the tmux client's argv for the moment it runs; as a server global
 * it would stay readable by every later session on the owner's socket. */
export function splitAgentEnv(env: NodeJS.ProcessEnv): { client: NodeJS.ProcessEnv; session: Record<string, string> } {
  const client: NodeJS.ProcessEnv = {};
  const session: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith('TILLER_')) continue;
    if (isRouteVar(name)) session[name] = value;
    else client[name] = value;
  }
  return { client, session };
}

/** Asynchronous on purpose: a wedged tmux server must not stall the helm. */
const runTmux: TmuxRun = (args, env) => new Promise((resolve) => {
  execFile('tmux', args, { env, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
    const code = (error as NodeJS.ErrnoException & { code?: unknown } | null)?.code;
    resolve({
      status: error ? (typeof code === 'number' ? code : null) : 0,
      stdout: stdout ?? '',
      stderr: (stderr ?? '').trim() || (error && typeof code !== 'number' ? error.message : ''),
    });
  });
});

export async function spawnAgentSession(
  engine: SpawnEngine,
  opts: { cwd?: string; launch?: Launch; env?: NodeJS.ProcessEnv } = {},
  tmux: TmuxRun = runTmux,
): Promise<SpawnResult> {
  if (engine !== 'claude' && engine !== 'codex') throw new SpawnError('Unknown agent engine.', 400);
  const cwd = opts.cwd && opts.cwd.trim() ? opts.cwd.trim() : homedir();
  if (!path.isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw new SpawnError('Spawn directory does not exist.', 400);
  }
  const socket = spawnSocket(engine);
  const { client: env, session: route } = splitAgentEnv(opts.env ?? agentEnv(engine));
  // A running server: count what this helm already spawned there, and drop
  // helm settings an older helm left in its globals, and (Claude) route
  // settings this session does not carry, as the owner's shim does.
  const listed = await tmux(['-L', socket, 'list-sessions', '-F', '#{session_name}'], env);
  if (listed.status === 0) {
    const spawned = listed.stdout.split('\n').filter((name) => isSpawnedSession(engine, name.trim())).length;
    if (spawned >= SPAWN_LIMIT) {
      throw new SpawnError(`${spawned} spawned ${engine} sessions are already running on the laptop; close one first.`, 429);
    }
    const globals = await tmux(['-L', socket, 'show-environment', '-g'], env);
    const stale = (name: string) => name.startsWith('TILLER_')
      || (engine === 'claude' && isRouteVar(name) && !(name in route));
    const leaked = globals.status === 0
      ? globals.stdout.split('\n').map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1])
        .filter((name): name is string => Boolean(name) && stale(name!))
      : [];
    for (const name of leaked) {
      const unset = await tmux(['-L', socket, 'set-environment', '-gu', name], env);
      if (unset.status !== 0) throw new SpawnError(`Could not clear ${name} from the ${socket} tmux server.`, 500);
    }
  }
  const sessionId = engine === 'claude' ? randomUUID() : null;
  const launcher = (opts.launch ?? agentLaunch)(engine, sessionId ? ['--session-id', sessionId] : []);
  const session = spawnSessionName(engine);
  const plan = spawnPlan(cwd, session, socket, launcher, route);
  const outcome = await tmux(plan.args, env);
  if (outcome.status !== 0) {
    throw new SpawnError(outcome.stderr || `tmux exited with ${outcome.status ?? 'an error'}.`, 500);
  }
  return { id: sessionId ? `claude-${sessionId}` : null, session, socket, cwd };
}
