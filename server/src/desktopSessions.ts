import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import {
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from 'node:fs';
import { promisify } from 'node:util';
import { tmuxInventory, wrapperFromSocket, type TmuxInventory } from './tmuxSockets.js';

const execFileAsync = promisify(execFile);

export type DesktopProcess = {
  pid: number;
  ppid: number;
  pgrp: number;
  session: number;
  ttyNumber: number;
  foregroundPgrp: number;
  tty: string | null;
  comm: string;
  executable: string | null;
};

export type DesktopTmuxClient = {
  pid: number;
  tty: string | null;
  wrapper: string;
  /** tmux session the client is attached to (`claude-bedrock-014208`). */
  session?: string | null;
};

/** One compositor window: Hyprland `address`, niri `id`; both carry a title. */
export type DesktopWindowRef = { address: string | null; title: string | null };

export type HeadedAgent = {
  engine: 'codex' | 'claude';
  wrapper: string;
  pid: number;
  ghosttyPid: number;
  surfacePid: number;
  tty: string | null;
  tmuxSession?: string | null;
  /**
   * The window heading this agent, when it can be told apart. Ghostty is one
   * process for every window, so pid says nothing; the join is the window
   * title against the tmux session name (the wrappers set `set-titles-string
   * '#S'`). Null while titles are ambiguous.
   */
  window?: DesktopWindowRef | null;
};

export type DesktopSurfaceBoundary = {
  ghosttyPid: number;
  rootPid: number;
  tty: string | null;
  ttyNumber: number;
  foregroundPgrp: number;
  foregroundPids: ReadonlySet<number>;
};

export type DesktopSessionSnapshot = {
  /** False means compositor inventory failed, not that the desktop has zero windows. */
  available: boolean;
  ghosttyWindows: number | null;
  agentCount: number | null;
  idleTerminalCount: number | null;
  headedAgents: HeadedAgent[];
  boundaries: DesktopSurfaceBoundary[];
};

type NiriWindow = { app_id?: unknown; class?: unknown; pid?: unknown; address?: unknown; id?: unknown; title?: unknown };

function unavailableSnapshot(): DesktopSessionSnapshot {
  return {
    available: false,
    ghosttyWindows: null,
    agentCount: null,
    idleTerminalCount: null,
    headedAgents: [],
    boundaries: [],
  };
}

function terminalPath(pid: number): string | null {
  try {
    const target = readlinkSync(`/proc/${pid}/fd/0`);
    return target.startsWith('/dev/') ? target : null;
  } catch {
    return null;
  }
}

/** Parse only the process-identity fields used by the surface-boundary scan. */
export function desktopProcessFromStat(
  raw: string,
  tty: string | null = null,
  executable: string | null = null,
): DesktopProcess | null {
  const open = raw.indexOf('(');
  const close = raw.lastIndexOf(')');
  if (open < 1 || close <= open) return null;
  const pid = Number(raw.slice(0, open).trim());
  const fields = raw.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  const ttyNumber = Number(fields[4]);
  const foregroundPgrp = Number(fields[5]);
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !Number.isSafeInteger(ppid) ||
    !Number.isSafeInteger(pgrp) ||
    !Number.isSafeInteger(session) ||
    !Number.isSafeInteger(ttyNumber) ||
    !Number.isSafeInteger(foregroundPgrp)
  ) {
    return null;
  }
  return {
    pid,
    ppid,
    pgrp,
    session,
    ttyNumber,
    foregroundPgrp,
    tty,
    comm: raw.slice(open + 1, close),
    executable,
  };
}

function processTable(): ReadonlyMap<number, DesktopProcess> {
  const rows = new Map<number, DesktopProcess>();
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return rows;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const executable = (() => {
        try {
          return readlinkSync(`/proc/${pid}/exe`);
        } catch {
          return null;
        }
      })();
      const row = desktopProcessFromStat(
        readFileSync(`/proc/${pid}/stat`, 'utf8'),
        terminalPath(pid),
        executable,
      );
      if (row) rows.set(pid, row);
    } catch {
      // Processes naturally disappear during a /proc walk.
    }
  }
  return rows;
}

function wrapperFromSession(name: string): string | null {
  const wrapper = name.split(':')[0]?.replace(/-\d+$/, '') ?? '';
  return /^[a-z][a-z0-9-]*$/.test(wrapper) ? wrapper : null;
}

async function tmuxClientTable(): Promise<ReadonlyMap<number, DesktopTmuxClient>> {
  const clients = new Map<number, DesktopTmuxClient>();
  // The shared inventory: one list-clients per live server, memoised for two
  // seconds and reused by socket resolution and headedness (a dead socket
  // file used to cost a tmux fork each; hundreds of leftovers stalled the loop).
  let inventory: TmuxInventory;
  try {
    inventory = await tmuxInventory();
  } catch {
    return clients;
  }
  for (const client of inventory.clients) {
    const wrapper = wrapperFromSocket(client.socket) ?? wrapperFromSession(client.session);
    if (!wrapper) continue;
    clients.set(client.pid, {
      pid: client.pid,
      tty: client.tty,
      wrapper,
      session: client.session.trim() || null,
    });
  }
  return clients;
}

function directAgent(processes: readonly DesktopProcess[]): {
  engine: 'codex' | 'claude';
  wrapper: string;
  pid: number;
} | null {
  for (const row of processes) {
    const comm = row.comm.toLowerCase();
    const leaf = row.executable ? basename(row.executable).toLowerCase() : '';
    if (comm === 'codex' || leaf === 'codex') {
      return { engine: 'codex', wrapper: 'codex', pid: row.pid };
    }
  }
  for (const row of processes) {
    const comm = row.comm.toLowerCase();
    const leaf = row.executable ? basename(row.executable).toLowerCase() : '';
    const claudeInstall = row.executable?.includes('/claude/versions/') === true;
    if (comm === 'claude' || leaf === 'claude' || leaf === 'claude.exe' || claudeInstall) {
      return { engine: 'claude', wrapper: 'claude', pid: row.pid };
    }
  }
  return null;
}

/**
 * Derive headed terminals from compositor-owned Ghostty surfaces. A process is
 * visible only when it belongs to a surface root's controlling tty AND its
 * current foreground process group. Descendants that allocate their own PTY
 * (for example a QA Claude launched from inside Codex) therefore do not count.
 */
export function desktopSnapshotFromState(
  windows: unknown,
  processes: ReadonlyMap<number, DesktopProcess>,
  tmuxClients: ReadonlyMap<number, DesktopTmuxClient>,
): DesktopSessionSnapshot {
  if (!Array.isArray(windows)) return unavailableSnapshot();
  const ghostty = (windows as NiriWindow[]).filter((row) => {
    const identity = row?.app_id ?? row?.class;
    const appId = typeof identity === 'string' ? identity.toLowerCase() : '';
    return appId.includes('ghostty') && Number.isSafeInteger(Number(row?.pid));
  });
  const ghosttyPids = new Set(ghostty.map((row) => Number(row.pid)));
  // Title → window, only where the title is unique; two "claude-bedrock"
  // windows cannot be told apart and must not be guessed.
  const byTitle = new Map<string, DesktopWindowRef | null>();
  for (const row of ghostty) {
    const title = typeof row.title === 'string' ? row.title : '';
    if (!title) continue;
    const address = typeof row.address === 'string' ? row.address
      : typeof row.id === 'number' || typeof row.id === 'string' ? String(row.id) : null;
    byTitle.set(title, byTitle.has(title) ? null : { address, title });
  }
  const roots = [...processes.values()]
    .filter((row) => ghosttyPids.has(row.ppid) && row.ttyNumber !== 0)
    .sort((a, b) => a.pid - b.pid);

  const boundaries: DesktopSurfaceBoundary[] = [];
  const headedAgents: HeadedAgent[] = [];
  let idleTerminalCount = 0;

  for (const root of roots) {
    const foreground = [...processes.values()].filter(
      (row) =>
        root.foregroundPgrp > 0 &&
        row.pgrp === root.foregroundPgrp &&
        row.ttyNumber === root.ttyNumber,
    );
    const foregroundPids = new Set(foreground.map((row) => row.pid));
    boundaries.push({
      ghosttyPid: root.ppid,
      rootPid: root.pid,
      tty: root.tty,
      ttyNumber: root.ttyNumber,
      foregroundPgrp: root.foregroundPgrp,
      foregroundPids,
    });

    const client = foreground
      .map((row) => tmuxClients.get(row.pid))
      .find((candidate): candidate is DesktopTmuxClient => Boolean(candidate));
    const direct = client ? null : directAgent(foreground);
    if (client) {
      headedAgents.push({
        engine: client.wrapper.startsWith('codex') ? 'codex' : 'claude',
        wrapper: client.wrapper,
        pid: client.pid,
        ghosttyPid: root.ppid,
        surfacePid: root.pid,
        tty: root.tty,
        tmuxSession: client.session ?? null,
        window: client.session ? byTitle.get(client.session) ?? null : null,
      });
    } else if (direct) {
      headedAgents.push({
        ...direct,
        ghosttyPid: root.ppid,
        surfacePid: root.pid,
        tty: root.tty,
      });
    } else {
      idleTerminalCount += 1;
    }
  }

  return {
    available: true,
    ghosttyWindows: ghostty.length,
    agentCount: headedAgents.length,
    idleTerminalCount,
    headedAgents,
    boundaries,
  };
}

/**
 * The window heading a session, by whichever identity the caller has: the
 * tmux session name, the client tty, or the client pid. Null when unknown.
 */
export function windowForAgent(
  snapshot: DesktopSessionSnapshot | null | undefined,
  match: { tmuxSession?: string | null; tty?: string | null; pid?: number | null },
): DesktopWindowRef | null {
  if (!snapshot?.available) return null;
  for (const agent of snapshot.headedAgents) {
    if (!agent.window) continue;
    if (match.tmuxSession && agent.tmuxSession === match.tmuxSession) return agent.window;
    if (match.tty && agent.tty === match.tty) return agent.window;
    if (match.pid && agent.pid === match.pid) return agent.window;
  }
  return null;
}

export type DesktopSessionDeps = {
  windows: () => Promise<unknown>;
  processes: () => ReadonlyMap<number, DesktopProcess>;
  tmuxClients: () => Promise<ReadonlyMap<number, DesktopTmuxClient>>;
};

/**
 * Compositor inventories to try, in order. The service inherits whatever
 * HYPRLAND_INSTANCE_SIGNATURE / NIRI_SOCKET the user manager had when it
 * started; after a compositor restart those point at dead sockets, so every
 * instance directory under XDG_RUNTIME_DIR is also tried, newest first.
 */
export function compositorCandidates(
  env: NodeJS.ProcessEnv,
  hyprInstances: readonly string[],
  niriSockets: readonly string[],
): { command: string; args: string[]; env: NodeJS.ProcessEnv }[] {
  type Candidate = { command: string; args: string[]; env: NodeJS.ProcessEnv };
  const hypr: Candidate[] = [...new Set([env.HYPRLAND_INSTANCE_SIGNATURE, ...hyprInstances].filter((v): v is string => Boolean(v)))]
    .map((signature) => ({ command: 'hyprctl', args: ['-j', 'clients'], env: { ...env, HYPRLAND_INSTANCE_SIGNATURE: signature } }));
  const niri: Candidate[] = [...new Set([env.NIRI_SOCKET, ...niriSockets].filter((v): v is string => Boolean(v)))]
    .map((socket) => ({ command: 'niri', args: ['msg', '-j', 'windows'], env: { ...env, NIRI_SOCKET: socket } }));
  if (!niri.length) niri.push({ command: 'niri', args: ['msg', '-j', 'windows'], env });
  return env.HYPRLAND_INSTANCE_SIGNATURE || hypr.length ? [...hypr, ...niri] : [...niri, ...hypr];
}

export function runtimeDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  return process.env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
}

export function hyprlandInstances(): string[] {
  try {
    const root = join(runtimeDir(), 'hypr');
    return readdirSync(root)
      .filter((name) => /^[A-Za-z0-9_]+$/.test(name))
      .map((name) => ({ name, mtime: statSync(join(root, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .map((row) => row.name);
  } catch {
    return [];
  }
}

function niriSockets(): string[] {
  try {
    const root = runtimeDir();
    return readdirSync(root)
      .filter((name) => /^niri\..*\.sock$/.test(name))
      .map((name) => join(root, name))
      .map((path) => ({ path, mtime: statSync(path).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .map((row) => row.path);
  } catch {
    return [];
  }
}

/**
 * Last resort when no compositor answers: every Ghostty process is treated as
 * a surface. Coarser than the compositor list (a minimised window still
 * counts) but far better than declaring every session detached.
 */
export function windowsFromProcesses(processes: ReadonlyMap<number, DesktopProcess>): NiriWindow[] {
  return [...processes.values()]
    .filter((row) => row.comm.toLowerCase().includes('ghostty') || (row.executable ?? '').toLowerCase().includes('ghostty'))
    .map((row) => ({ app_id: 'ghostty', pid: row.pid }));
}

export async function compositorWindows(): Promise<unknown> {
  for (const candidate of compositorCandidates(process.env, hyprlandInstances(), niriSockets())) {
    try {
      const { stdout } = await execFileAsync(candidate.command, candidate.args, {
        timeout: 3000, maxBuffer: 4 * 1024 * 1024, env: candidate.env,
      });
      const rows: unknown = JSON.parse(stdout);
      if (Array.isArray(rows)) return rows;
    } catch { /* stale instance, other compositor, or none */ }
  }
  const synthesized = windowsFromProcesses(processTable());
  if (synthesized.length) return synthesized;
  throw new Error('No supported compositor inventory available');
}

const desktopSessionDefaults: DesktopSessionDeps = {
  windows: compositorWindows,
  processes: processTable,
  tmuxClients: tmuxClientTable,
};

export async function inspectDesktopSessions(
  deps: DesktopSessionDeps = desktopSessionDefaults,
): Promise<DesktopSessionSnapshot> {
  try {
    const [windows, processes, clients] = await Promise.all([
      deps.windows(),
      Promise.resolve(deps.processes()),
      deps.tmuxClients(),
    ]);
    return desktopSnapshotFromState(windows, processes, clients);
  } catch {
    return unavailableSnapshot();
  }
}

/** Exact process membership in a visible surface's current foreground group. */
export function desktopHasForegroundProcess(
  snapshot: DesktopSessionSnapshot,
  pid: number,
  tty: string | null = null,
): boolean {
  if (!snapshot.available) return false;
  return snapshot.boundaries.some(
    (boundary) =>
      boundary.foregroundPids.has(pid) &&
      (tty === null || boundary.tty === tty),
  );
}
