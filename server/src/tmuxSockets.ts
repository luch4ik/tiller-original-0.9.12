/**
 * Which tmux socket files have a server behind them.
 *
 * A finished agent leaves its socket file in the tmux directory (kill-server
 * does not unlink it), and the helm's own test suite left two per autodeploy
 * run. Every inventory then forked `tmux` once per file; forking a multi-GB
 * Node heap costs ~15 ms of blocked event loop apiece, and at 250 leftovers a
 * single /api/claude/sessions call stalled the whole server for seconds
 * (2026-09-19). /proc/net/unix lists every bound unix socket path, so the dead
 * files are skipped with one file read and no spawn.
 */
import { readdirSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function tmuxSocketDir(uid: number): string {
  return join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${uid}`);
}

/** Paths a process is currently bound to; null when /proc/net/unix is unreadable. */
export function boundUnixSocketPaths(source = '/proc/net/unix'): ReadonlySet<string> | null {
  let text: string;
  try {
    text = readFileSync(source, 'utf8');
  } catch {
    return null;
  }
  const paths = new Set<string>();
  // Num RefCount Protocol Flags Type St Inode Path — Path is absent for unnamed
  // sockets and starts with '@' for abstract ones.
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 8 && cols[7].startsWith('/')) paths.add(cols[7]);
  }
  return paths;
}

/**
 * Socket files under `root` that pass `accept` and have a live server. When
 * the bound-path list cannot be read (not Linux, /proc hidden) every socket
 * file is returned and the callers' per-socket error handling takes over.
 */
export function liveTmuxSockets(
  root: string,
  accept: (name: string) => boolean,
  bound: ReadonlySet<string> | null = boundUnixSocketPaths(),
): string[] {
  let names: string[];
  try {
    names = readdirSync(root).filter((name) => {
      if (!accept(name)) return false;
      try {
        return lstatSync(join(root, name)).isSocket();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
  if (bound === null) return names;
  return names.filter((name) => bound.has(join(root, name)));
}

// ------------------------------------------------------------- inventory

/** Build one tmux invocation without ever putting the socket name through a shell.
 * `null` is tmux's default socket (no `-L`), kept for sessions launched before
 * the per-wrapper `agent-<name>` isolation. */
export function tmuxArgs(socket: string | null, command: readonly string[]): string[] {
  return socket === null ? [...command] : ['-L', socket, ...command];
}

export type TmuxRunner = (args: string[]) => Promise<string>;

export type TmuxPane = {
  socket: string | null;
  /** Current session name — a renamed session differs from what the registry recorded. */
  session: string;
  /** Canonical `#{session_name}:#{window_id}.#{pane_id}` as tmux prints it now. */
  target: string;
  paneId: string;
  tty: string | null;
  /** The pane's root process (the wrapper's shell or the agent itself). */
  pid: number | null;
};

export type TmuxClient = { socket: string | null; pid: number; tty: string | null; session: string };

export type TmuxInventory = { at: number; sockets: Array<string | null>; panes: TmuxPane[]; clients: TmuxClient[] };

export type TmuxInventoryDeps = {
  run: TmuxRunner;
  /** Sockets to ask, in preference order; `null` = default socket. */
  sockets: () => Array<string | null>;
  now: () => number;
};

async function tmuxStdout(args: string[]): Promise<string> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve, reject) => {
    execFile('tmux', args, { timeout: 3000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/**
 * Every live tmux server this user can reach: `agent-*` wrappers first, then
 * the default socket. Dead socket files are skipped without a spawn.
 */
export function agentTmuxSockets(): Array<string | null> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) return [];
  const root = tmuxSocketDir(uid);
  const names = liveTmuxSockets(root, (name) => /^agent-[A-Za-z0-9_.-]+$/.test(name) || name === 'default');
  const agents = names.filter((name) => name !== 'default').sort();
  return names.includes('default') ? [...agents, null] : agents;
}

export const PANE_FORMAT = '#{session_name}:#{window_id}.#{pane_id}\t#{pane_tty}\t#{pane_pid}\t#{session_name}\t#{pane_id}';
export const CLIENT_FORMAT = '#{client_pid}\t#{client_tty}\t#{client_session}';

export function parsePaneTable(socket: string | null, stdout: string): TmuxPane[] {
  const panes: TmuxPane[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const [target, tty, pidText, session, paneId] = line.split('\t');
    if (!target || !paneId || !/^%\d+$/.test(paneId)) continue;
    const pid = Number(pidText);
    panes.push({
      socket,
      session: session ?? target.split(':')[0],
      target,
      paneId,
      tty: tty?.startsWith('/dev/') ? tty : null,
      pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    });
  }
  return panes;
}

export function parseClientTable(socket: string | null, stdout: string): TmuxClient[] {
  const clients: TmuxClient[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const [pidText, tty, session] = line.split('\t');
    const pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !session) continue;
    clients.push({ socket, pid, tty: tty?.startsWith('/dev/') ? tty : null, session });
  }
  return clients;
}

async function buildInventory(deps: TmuxInventoryDeps): Promise<TmuxInventory> {
  const sockets = deps.sockets();
  const seenTty = new Set<string>();
  const panes: TmuxPane[] = [];
  const clients: TmuxClient[] = [];
  // One list-panes and one list-clients per server, all servers in parallel.
  const groups = await Promise.all(sockets.map(async (socket) => {
    let paneRows: TmuxPane[] = [];
    let clientRows: TmuxClient[] = [];
    try {
      paneRows = parsePaneTable(socket, await deps.run(tmuxArgs(socket, ['list-panes', '-a', '-F', PANE_FORMAT])));
    } catch {
      return { paneRows, clientRows }; // no server behind the socket after all
    }
    try {
      clientRows = parseClientTable(socket, await deps.run(tmuxArgs(socket, ['list-clients', '-F', CLIENT_FORMAT])));
    } catch {
      /* a server with no clients is the detached case */
    }
    return { paneRows, clientRows };
  }));
  for (const group of groups) {
    for (const pane of group.paneRows) {
      // The default socket can be an alias of an agent server (TMUX set in
      // the environment): the same pty must not appear twice.
      if (pane.tty) {
        if (seenTty.has(pane.tty)) continue;
        seenTty.add(pane.tty);
      }
      panes.push(pane);
    }
    clients.push(...group.clientRows);
  }
  return { at: deps.now(), sockets, panes, clients };
}

const inventoryDefaults: TmuxInventoryDeps = { run: tmuxStdout, sockets: agentTmuxSockets, now: Date.now };
export const TMUX_INVENTORY_TTL_MS = 2000;
let inventoryMemo: { at: number; value: Promise<TmuxInventory> } | null = null;

/**
 * Panes and clients of every live tmux server, one `list-panes -a` and one
 * `list-clients` per server, shared by socket resolution, headedness and the
 * desktop snapshot for two seconds. Injected deps bypass the memo (fixtures).
 */
export function tmuxInventory(deps?: Partial<TmuxInventoryDeps>): Promise<TmuxInventory> {
  if (deps) return buildInventory({ ...inventoryDefaults, ...deps });
  const now = Date.now();
  if (inventoryMemo && now - inventoryMemo.at < TMUX_INVENTORY_TTL_MS) return inventoryMemo.value;
  const memo = { at: now, value: null as unknown as Promise<TmuxInventory> };
  memo.value = buildInventory(inventoryDefaults).catch((err) => {
    if (inventoryMemo === memo) inventoryMemo = null;
    throw err;
  });
  inventoryMemo = memo;
  return memo.value;
}

export function forgetTmuxInventory(): void {
  inventoryMemo = null;
}

/** `agent-claude-bedrock` → `claude-bedrock`; the default socket names no wrapper. */
export function wrapperFromSocket(socket: string | null): string | null {
  if (!socket || !socket.startsWith('agent-')) return null;
  const wrapper = socket.slice('agent-'.length);
  return /^[a-z][a-z0-9-]*$/.test(wrapper) ? wrapper : null;
}

/** Parent pid from `/proc/<pid>/stat`, tolerant of a comm containing spaces. */
export function parentPidFromStat(raw: string): number | null {
  const close = raw.lastIndexOf(')');
  if (close < 0) return null;
  const fields = raw.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  return Number.isSafeInteger(ppid) && ppid > 0 ? ppid : null;
}

function readParentPid(pid: number): number | null {
  try {
    return parentPidFromStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

/** True when `ancestor` is `pid` or one of its ancestors (a few levels up). */
export function paneOwnsProcess(
  ancestor: number,
  pid: number,
  readPpid: (pid: number) => number | null = readParentPid,
  maxDepth = 6,
): boolean {
  let current: number | null = pid;
  for (let depth = 0; current !== null && depth <= maxDepth; depth++) {
    if (current === ancestor) return true;
    current = readPpid(current);
  }
  return false;
}

/**
 * The pane hosting a live process. The pty is unique on the machine, so a tty
 * match is decisive whatever the session was renamed to; without a tty the
 * registry's canonical target must match AND the pane's root process must be
 * the agent or one of its ancestors — a same-named pane on another server can
 * never be picked.
 */
export function matchTmuxPane(
  panes: readonly TmuxPane[],
  live: { tmux: string | null; tty: string | null; pid: number | null },
  readPpid: (pid: number) => number | null = readParentPid,
): TmuxPane | null {
  const target = live.tmux;
  const paneId = target ? /%\d+$/.exec(target)?.[0] ?? null : null;
  if (live.tty) {
    const byTty = panes.filter((pane) => pane.tty === live.tty);
    if (byTty.length) {
      return byTty.find((pane) => pane.target === target)
        ?? byTty.find((pane) => pane.paneId === paneId)
        ?? byTty.find((pane) => pane.socket !== null)
        ?? byTty[0];
    }
    return null;
  }
  if (!target || !live.pid) return null;
  for (const pane of panes) {
    if (pane.target !== target || pane.pid === null) continue;
    if (paneOwnsProcess(pane.pid, live.pid, readPpid)) return pane;
  }
  return null;
}

/** Clients attached to the pane's session on the same server. */
export function clientsOfPane(inventory: Pick<TmuxInventory, 'clients'>, pane: TmuxPane): TmuxClient[] {
  return inventory.clients.filter((client) => client.socket === pane.socket && client.session === pane.session);
}
