import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  consumeEcho,
  ECHO_PENDING_MS,
  headedTerminals,
  kickWatch,
  noteTerminalEcho,
  pollWatchNow,
  stopWatch,
  watchBursting,
  watchSession,
  lastPromptFromTranscriptTail,
  liveFromRegistry,
  liveSessionsFromRows,
  procStartFromStat,
  promptReady,
  registryBySessionRoots,
  registryRootsWithLiveRows,
  registrySearchRoots,
  liveConfigHomes,
  registrySignature,
  releaseDirectSession,
  resolveTmuxEndpoint,
  scanTranscriptTail,
  startSessionsWatcher,
  steerPane,
  terminalEchoItem,
  terminalIsHeaded,
  terminalInfo,
  tmuxArgs,
  validatedRegistryRecord,
  wrapperOf,
  type LiveInfo,
  type RegistryInfo,
  type ResolvedTmuxEndpoint, terminalInjectionText, splitJsonlChunk } from './sessions.js';
import { CLIENT_FORMAT, PANE_FORMAT, type TmuxInventory } from './tmuxSockets.js';
import type { DesktopSessionSnapshot } from './desktopSessions.js';

function procStat(start: number, name = 'claude worker (owned)'): string {
  // Fields following comm begin at field 3 (state). starttime is field 22.
  const fields = ['S', ...Array.from({ length: 18 }, () => '0'), String(start), '0'];
  return `321 (${name}) ${fields.join(' ')}`;
}

function registry(pid: number, procStart = 1234, extra: Partial<RegistryInfo> = {}): RegistryInfo {
  return {
    pid,
    procStart,
    tty: '/dev/pts/7',
    tmux: 'fable-181744:@0.%0',
    messagingSocketPath: '/tmp/claude-owned.sock',
    version: 'fixture',
    name: null,
    status: null,
    statusUpdatedAt: null,
    cwd: null,
    startedAt: null,
    home: null,
    ...extra,
  };
}

function tmuxLive(overrides: Partial<LiveInfo> = {}): LiveInfo {
  return {
    kind: 'interactive',
    state: 'idle',
    name: 'fable-181744',
    cwd: '/home/example/project',
    startedAt: 1234,
    pid: 321,
    procStart: 1234,
    tty: '/dev/pts/7',
    tmux: 'fable-181744:@0.%0',
    messagingSocketPath: '/tmp/claude-owned.sock',
    version: 'fixture',
    statusUpdatedAt: null,
    home: null,
    ...overrides,
  };
}

/** A fake tmux: one pane table and one client table per socket, in the real formats. */
function fakeTmux(servers: Record<string, { panes: string[]; clients?: string[] }>) {
  const calls: string[][] = [];
  const key = (args: string[]) => (args[0] === '-L' ? args[1] : 'default');
  const run = async (args: string[]) => {
    calls.push([...args]);
    const server = servers[key(args)];
    if (!server) throw new Error('no server running');
    if (args.includes('list-panes')) {
      assert.equal(args[args.length - 1], PANE_FORMAT);
      return server.panes.join('\n') + '\n';
    }
    if (args.includes('list-clients')) {
      assert.equal(args[args.length - 1], CLIENT_FORMAT);
      return (server.clients ?? []).join('\n') + '\n';
    }
    return '';
  };
  const sockets = () => Object.keys(servers).map((name) => (name === 'default' ? null : name));
  return { run, sockets, calls };
}
const pane = (target: string, tty: string, pid: number) => `${target}\t${tty}\t${pid}\t${target.split(':')[0]}\t${/%\d+$/.exec(target)![0]}`;
const client = (pid: number, tty: string, session: string) => `${pid}\t${tty}\t${session}`;


test('procStartFromStat reads field 22 even when comm contains spaces and closing parens', () => {
  assert.equal(procStartFromStat(procStat(987654)), 987654);
  assert.equal(procStartFromStat('not a proc stat row'), null);
  assert.equal(procStartFromStat('1 (claude) S 0'), null);
});

test('registry row requires an interactive process with the same procStart identity', () => {
  const base = {
    sessionId: 'session-live',
    kind: 'interactive',
    pid: 321,
    procStart: 987654,
    tty: null,
    tmux: 'fable-181744:@0.%0',
    messagingSocketPath: '/tmp/claude-owned.sock',
    version: 'fixture',
  };
  const record = validatedRegistryRecord(
    base,
    () => 987654,
    () => '/dev/pts/7',
  );
  assert.equal(record?.sessionId, 'session-live');
  assert.deepEqual(record?.info, registry(321, 987654));

  assert.equal(validatedRegistryRecord(base, () => 987655), null, 'PID reuse must be rejected');
  assert.equal(validatedRegistryRecord(base, () => null), null, 'vanished PID must be rejected');
  assert.equal(validatedRegistryRecord({ ...base, procStart: null }, () => 987654), null);
  assert.equal(
    validatedRegistryRecord({ ...base, kind: 'background' }, () => 987654),
    null,
    'a live fork does not own the parent interactive transcript',
  );
});

test('registry rows of Claude Code 2.1.28x: pid namespace, spare processes and what a waiting terminal needs', () => {
  const base = {
    sessionId: 'session-live', kind: 'interactive', pid: 321, procStart: 987654,
    pidDomain: 'linux:aaaa:pid:[4026531836]', status: 'waiting', waitingFor: 'input needed',
  };
  const ok = validatedRegistryRecord(base, () => 987654, () => null, null, 'linux:aaaa:pid:[4026531836]');
  assert.equal(ok?.info.status, 'waiting');
  assert.equal(ok?.info.waitingFor, 'input needed');
  assert.equal(liveFromRegistry(new Map([['session-live', ok!.info]])).get('session-live')?.waitingFor, 'input needed');
  assert.equal(
    validatedRegistryRecord(base, () => 987654, () => null, null, 'linux:aaaa:pid:[4026532666]'),
    null,
    'a pid from another PID namespace (a sandboxed session) is not this machine\'s pid',
  );
  assert.ok(validatedRegistryRecord(base, () => 987654, () => null, null, null), 'an unknown local namespace skips the check');
  assert.equal(validatedRegistryRecord({ ...base, spare: true }, () => 987654, () => null, null, null), null, 'a spare holds no session yet');
  const busy = validatedRegistryRecord({ ...base, status: 'busy' }, () => 987654, () => null, null, null);
  assert.equal(busy?.info.waitingFor, undefined, 'waitingFor rides only with status waiting');
});

test('registry discovery includes isolated wrapper config homes and rejects ownership conflicts', () => {
  const home = mkdtempSync(join(tmpdir(), 'tiller-registry-roots-'));
  try {
    const plain = join(home, '.claude', 'sessions');
    const grok = join(home, '.config', 'grok', 'claude-config', 'sessions');
    mkdirSync(plain, { recursive: true });
    mkdirSync(grok, { recursive: true });
    writeFileSync(join(plain, 'plain.json'), JSON.stringify({
      sessionId: 'plain-session', kind: 'interactive', pid: 101, procStart: 1001,
    }));
    writeFileSync(join(grok, 'grok.json'), JSON.stringify({
      sessionId: 'grok-session', kind: 'interactive', pid: 202, procStart: 2002,
    }));
    writeFileSync(join(plain, 'conflict.json'), JSON.stringify({
      sessionId: 'conflicted-session', kind: 'interactive', pid: 303, procStart: 3003,
    }));
    writeFileSync(join(grok, 'conflict.json'), JSON.stringify({
      sessionId: 'conflicted-session', kind: 'interactive', pid: 404, procStart: 4004,
    }));

    const starts = new Map([[101, 1001], [202, 2002], [303, 3003], [404, 4004]]);
    const roots = registrySearchRoots(home);
    assert.ok(roots.includes(plain));
    assert.ok(roots.includes(grok));
    const found = registryBySessionRoots(
      roots,
      (pid) => starts.get(pid) ?? null,
      (pid) => `/dev/pts/${pid}`,
    );
    assert.deepEqual([...found.keys()].sort(), ['grok-session', 'plain-session']);
    assert.equal(found.get('grok-session')?.tty, '/dev/pts/202');
    assert.equal(found.has('conflicted-session'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('wrapper homes that are ~/.config/<wrapper> itself, or only seen on a live process, are searched', () => {
  const home = mkdtempSync(join(tmpdir(), 'tiller-flat-homes-'));
  try {
    const alt2 = join(home, '.config', 'claude-alt2');
    const odd = join(home, 'elsewhere', 'odd-home');
    const notClaude = join(home, '.config', 'some-app');
    mkdirSync(join(alt2, 'sessions'), { recursive: true });
    mkdirSync(join(alt2, 'projects'), { recursive: true });
    mkdirSync(join(odd, 'sessions'), { recursive: true });
    // A foreign app's `sessions` dir without Claude's projects/settings is not a config home.
    mkdirSync(join(notClaude, 'sessions'), { recursive: true });
    writeFileSync(join(alt2, 'sessions', 'a.json'), JSON.stringify({
      sessionId: 'alt2-session', kind: 'interactive', pid: 505, procStart: 5005,
    }));
    writeFileSync(join(odd, 'sessions', 'b.json'), JSON.stringify({
      sessionId: 'odd-session', kind: 'interactive', pid: 606, procStart: 6006,
    }));
    const roots = registrySearchRoots(home, [odd]);
    assert.ok(roots.includes(join(alt2, 'sessions')));
    assert.ok(roots.includes(join(odd, 'sessions')));
    assert.ok(!roots.includes(join(notClaude, 'sessions')));
    const starts = new Map([[505, 5005], [606, 6006]]);
    const found = registryBySessionRoots(roots, (pid) => starts.get(pid) ?? null, () => '/dev/pts/9');
    assert.equal(found.get('alt2-session')?.home, alt2);
    assert.equal(wrapperOf({ tmux: null, name: null, home: found.get('alt2-session')!.home }), 'claude-alt2');
    assert.equal(found.get('odd-session')?.home, odd);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('live config homes come from running claude processes only', () => {
  const proc = mkdtempSync(join(tmpdir(), 'tiller-proc-'));
  try {
    const row = (pid: number, comm: string, env: string[]) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, String(pid), 'comm'), comm + '\n');
      writeFileSync(join(proc, String(pid), 'environ'), env.join('\0') + '\0');
    };
    row(11, 'claude', ['HOME=/h', 'CLAUDE_CONFIG_DIR=/h/.config/claude-alt2/']);
    row(12, 'claude', ['HOME=/h']);
    row(13, 'node', ['CLAUDE_CONFIG_DIR=/h/not-claude']);
    row(14, 'claude', ['CLAUDE_CONFIG_DIR=relative/dir']);
    mkdirSync(join(proc, 'self'));
    assert.deepEqual(liveConfigHomes(proc), ['/h/.config/claude-alt2']);
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});

test('agents are listed once per config home that holds a live registry row', () => {
  const home = mkdtempSync(join(tmpdir(), 'tiller-live-homes-'));
  try {
    const plain = join(home, '.claude', 'sessions');
    const bedrock = join(home, '.config', 'claude-bedrock', 'claude-config', 'sessions');
    const stale = join(home, '.config', 'klaude', 'claude-config', 'sessions');
    const alias = join(home, '.config', 'claudeep', 'claude-config');
    for (const dir of [plain, bedrock, stale, alias]) mkdirSync(dir, { recursive: true });
    // claudeep shares the plain registry through a symlink: one listing, not two.
    symlinkSync(plain, join(alias, 'sessions'));
    writeFileSync(join(plain, 'a.json'), JSON.stringify({
      sessionId: 'plain-session', kind: 'interactive', pid: 101, procStart: 1001,
    }));
    writeFileSync(join(bedrock, 'b.json'), JSON.stringify({
      sessionId: 'bedrock-session', kind: 'interactive', pid: 202, procStart: 2002,
    }));
    // klaude's only row names a pid the kernel has since reused: nothing live there.
    writeFileSync(join(stale, 'c.json'), JSON.stringify({
      sessionId: 'stale-session', kind: 'interactive', pid: 303, procStart: 3003,
    }));

    const starts = new Map([[101, 1001], [202, 2002], [303, 9999]]);
    const live = registryRootsWithLiveRows(
      registrySearchRoots(home),
      (pid) => starts.get(pid) ?? null,
      (pid) => `/dev/pts/${pid}`,
    );
    assert.equal(live.length, 2);
    assert.deepEqual(
      live.map((root) => realpathSync(root)).sort(),
      [plain, bedrock].map((root) => realpathSync(root)).sort(),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('agent rows from several config homes join one merged registry', () => {
  const records = new Map<string, RegistryInfo>([
    ['plain-session', registry(101)],
    ['bedrock-session', registry(202)],
  ]);
  // Two `agents --json` listings, one per CLAUDE_CONFIG_DIR, concatenated.
  const rows = [
    { sessionId: 'plain-session', kind: 'interactive', pid: 101, name: 'nvx-26' },
    { sessionId: 'bedrock-session', kind: 'interactive', pid: 202, name: 'nvx-a9' },
  ];
  const live = liveSessionsFromRows(rows, records);
  assert.deepEqual([...live.keys()].sort(), ['bedrock-session', 'plain-session']);
  assert.equal(live.get('bedrock-session')?.name, 'nvx-a9');
});

test('only PID-matched interactive agent rows lock historical sessions', () => {
  const records = new Map<string, RegistryInfo>([
    ['session-live', registry(321)],
    ['session-background', registry(654)],
    ['session-pidless', registry(777)],
    ['session-mismatch', registry(888)],
  ]);
  const rows = [
    {
      sessionId: 'session-background',
      kind: 'background',
      state: 'blocked',
      pid: 654,
      name: 'forked job using parent history',
    },
    {
      sessionId: 'session-pidless',
      kind: 'interactive',
      state: 'blocked',
      pid: null,
      name: 'stale blocked row',
    },
    {
      sessionId: 'session-mismatch',
      kind: 'interactive',
      pid: 889,
      name: 'reused or misidentified pid',
    },
    {
      sessionId: 'session-live',
      kind: 'interactive',
      status: 'idle',
      pid: 321,
      name: 'fable-181744',
    },
  ];

  const live = liveSessionsFromRows(rows, records);
  assert.deepEqual([...live.keys()], ['session-live']);
  assert.equal(live.get('session-live')?.state, 'idle');
  assert.equal(live.get('session-live')?.cwd, null);
  assert.equal(live.get('session-live')?.startedAt, null);
  assert.deepEqual(terminalInfo(live.get('session-live')), {
    available: true,
    kind: 'tmux',
    label: 'fable-181744',
    takeover: null,
  });
});

test('direct PTY and messaging-socket sessions remain read-only but not terminal-addressable', () => {
  const info = registry(4321);
  info.tmux = null;
  info.tty = '/dev/pts/9';
  const live = liveSessionsFromRows(
    [{ sessionId: 'direct', kind: 'interactive', pid: 4321, name: 'direct-pty' }],
    new Map([['direct', info]]),
  );

  assert.ok(live.has('direct'), 'a validated direct interactive process still owns its transcript');
  assert.deepEqual(terminalInfo(live.get('direct')), {
    available: false,
    kind: null,
    label: 'direct-pty',
    takeover: { pid: 4321, procStart: 1234 },
  });
});

test('direct takeover signals only the exact leased process identity', async () => {
  const direct = tmuxLive({
    name: 'direct-pty',
    pid: 4321,
    procStart: 9001,
    tmux: null,
  });
  const signals: Array<[number, NodeJS.Signals]> = [];
  let liveReads = 0;
  let startReads = 0;
  await releaseDirectSession('claude', 'direct', { pid: 4321, procStart: 9001 }, 1000, {
    live: async () => liveReads++ === 0 ? new Map([['direct', direct]]) : new Map(),
    readStart: () => startReads++ === 0 ? 9001 : null,
    signal: (pid, signal) => signals.push([pid, signal]),
    sleep: async () => {},
    now: () => 0,
  });
  assert.deepEqual(signals, [[4321, 'SIGTERM']]);
});

test('direct takeover fails closed on lease mismatch without signalling', async () => {
  const direct = tmuxLive({ pid: 4321, procStart: 9002, tmux: null });
  const signals: NodeJS.Signals[] = [];
  await assert.rejects(
    releaseDirectSession('claude', 'direct', { pid: 4321, procStart: 9001 }, 1000, {
      live: async () => new Map([['direct', direct]]),
      readStart: () => 9002,
      signal: (_pid, signal) => signals.push(signal),
      sleep: async () => {},
      now: () => 0,
    }),
    /changed owner/,
  );
  assert.deepEqual(signals, []);
});

test('direct takeover timeout never escalates beyond SIGTERM', async () => {
  const direct = tmuxLive({ pid: 4321, procStart: 9001, tmux: null });
  const signals: NodeJS.Signals[] = [];
  await assert.rejects(
    releaseDirectSession('claude', 'direct', { pid: 4321, procStart: 9001 }, 0, {
      live: async () => new Map([['direct', direct]]),
      readStart: () => 9001,
      signal: (_pid, signal) => signals.push(signal),
      sleep: async () => {},
      now: () => 0,
    }),
    /not force-killed/,
  );
  assert.deepEqual(signals, ['SIGTERM']);
});

test('tmux endpoint is found by pty on whichever live server hosts it, and commands keep the socket', async () => {
  const live = tmuxLive();
  const tmux = fakeTmux({
    'agent-fable': { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 320)] },
    'agent-klaude': { panes: [pane('klaude-181744:@0.%0', '/dev/pts/9', 330)] },
  });
  const endpoint = await resolveTmuxEndpoint(live, tmux);
  assert.deepEqual(endpoint, { socket: 'agent-fable', target: live.tmux, session: 'fable-181744', tty: '/dev/pts/7' });
  // One list-panes and one list-clients per server, nothing per session.
  assert.deepEqual(tmux.calls.map((c) => c.filter((a) => a === 'list-panes' || a === 'list-clients')[0]).sort(),
    ['list-clients', 'list-clients', 'list-panes', 'list-panes']);
  const socket = endpoint?.socket ?? null;
  assert.deepEqual(tmuxArgs(socket, ['send-keys', '-t', endpoint!.target, 'Enter']),
    ['-L', 'agent-fable', 'send-keys', '-t', live.tmux, 'Enter']);
});

test('renamed and resumed sessions resolve: the registry target names a session that no longer exists', async () => {
  const tmux = fakeTmux({
    'agent-claude-bedrock': { panes: [
      pane('spore-monitor:@3.%3', '/dev/pts/10', 149225),
      pane('claude-bedrock-r-519c4d44:@8.%8', '/dev/pts/1', 444718),
      pane('claude-bedrock-142952:@11.%11', '/dev/pts/4', 575560),
    ] },
  });
  // Renamed after launch: the registry still says claude-bedrock-113512:@3.%3.
  const renamed = tmuxLive({ pid: 149225, tty: '/dev/pts/10', tmux: 'claude-bedrock-113512:@3.%3', name: 'nvx-6c' });
  assert.deepEqual(await resolveTmuxEndpoint(renamed, tmux),
    { socket: 'agent-claude-bedrock', target: 'spore-monitor:@3.%3', session: 'spore-monitor', tty: '/dev/pts/10' });
  // Resumed under `<wrapper>-r-<id>`: no socket is derivable from the name.
  const resumed = tmuxLive({ pid: 444718, tty: '/dev/pts/1', tmux: 'claude-bedrock-r-519c4d44:@8.%8', name: 'nvx-59' });
  assert.equal((await resolveTmuxEndpoint(resumed, tmux))?.socket, 'agent-claude-bedrock');
  // Registry `tmux` already current: matched by tty AND target.
  const plain = tmuxLive({ pid: 575560, tty: '/dev/pts/4', tmux: 'claude-bedrock-142952:@11.%11' });
  assert.equal((await resolveTmuxEndpoint(plain, tmux))?.target, 'claude-bedrock-142952:@11.%11');
  assert.equal(wrapperOf(renamed, 'agent-claude-bedrock'), 'claude-bedrock');
  assert.equal(wrapperOf(resumed), 'claude-bedrock', 'the -r- resume suffix is not a wrapper');
  assert.equal(wrapperOf({ tmux: 'spore-monitor:@3.%3', name: 'nvx-59', home: '/home/example/.config/claude-bedrock/claude-config' }), 'claude-bedrock');
  assert.equal(wrapperOf({ tmux: 'spore-monitor:@3.%3', name: 'nvx-59', home: '/home/example/.claude' }), 'claude');
  assert.equal(wrapperOf({ tmux: null, name: 'nvx-59' }), 'claude', 'a derived agent name is not a wrapper');
  assert.equal(wrapperOf({ tmux: 'nvx-root:@0.%0', name: 'nvx-aa', home: '/home/example/.config/claude-alt2' }), 'claude-alt2');
  assert.equal(wrapperOf({ tmux: null, name: 'nvx-aa', home: '/home/example/.config/claude-alt2.pre-clear-1' }), 'claude');
});

test('the default tmux socket is a candidate and a pane on no server yields null', async () => {
  const live = tmuxLive({ name: 'claude-142046', tmux: 'claude-142046:@0.%0', tty: '/dev/pts/12' });
  const tmux = fakeTmux({
    'agent-fable': { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 320)] },
    default: { panes: [pane('claude-142046:@0.%0', '/dev/pts/12', 340)] },
  });
  assert.deepEqual(await resolveTmuxEndpoint(live, tmux),
    { socket: null, target: live.tmux, session: 'claude-142046', tty: '/dev/pts/12' });
  assert.deepEqual(tmuxArgs(null, ['send-keys', '-t', live.tmux!, 'Enter']), ['send-keys', '-t', live.tmux, 'Enter']);
  const gone = tmuxLive({ tty: '/dev/pts/99', tmux: 'fable-181744:@0.%0' });
  assert.equal(await resolveTmuxEndpoint(gone, tmux), null, 'no pane owns that pty');
  // The default socket aliasing an agent server (TMUX set) must not double a pane.
  const aliased = fakeTmux({
    'agent-fable': { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 320)] },
    default: { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 320)] },
  });
  assert.equal((await resolveTmuxEndpoint(tmuxLive(), aliased))?.socket, 'agent-fable');
});

test('without a pty the target must match AND the pane must own the process', async () => {
  const live = tmuxLive({ tty: null, pid: 321 });
  const tmux = fakeTmux({
    'agent-fable': { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 300)] },
    'agent-other': { panes: [pane('fable-181744:@0.%0', '/dev/pts/8', 900)] },
  });
  // terminalInfo needs a tty to be addressable at all: null here by contract.
  assert.equal(await resolveTmuxEndpoint(live, tmux), null);
  const { matchTmuxPane } = await import('./tmuxSockets.js');
  const panes = [
    { socket: 'agent-fable', session: 'fable-181744', target: 'fable-181744:@0.%0', paneId: '%0', tty: '/dev/pts/7', pid: 300 },
    { socket: 'agent-other', session: 'fable-181744', target: 'fable-181744:@0.%0', paneId: '%0', tty: '/dev/pts/8', pid: 900 },
  ];
  const ppid = new Map([[321, 310], [310, 300]]);
  const readPpid = (pid: number) => ppid.get(pid) ?? null;
  assert.equal(matchTmuxPane(panes, { tmux: 'fable-181744:@0.%0', tty: null, pid: 321 }, readPpid)?.socket, 'agent-fable');
  assert.equal(matchTmuxPane(panes, { tmux: 'fable-181744:@0.%0', tty: null, pid: 555 }, readPpid), null);
  assert.equal(matchTmuxPane(panes, { tmux: 'fable-181744:@0.%0', tty: '/dev/pts/8', pid: 321 })?.socket, 'agent-other', 'the pty wins');
});

const desktopWith = (boundaries: DesktopSessionSnapshot['boundaries']): DesktopSessionSnapshot => ({
  available: true, ghosttyWindows: boundaries.length, agentCount: boundaries.length, idleTerminalCount: 0, headedAgents: [], boundaries,
});
const boundary = (tty: string, pgrp: number, pids: number[]) => ({
  ghosttyPid: 100, rootPid: 200, tty, ttyNumber: Number(tty.split('/').pop()), foregroundPgrp: pgrp, foregroundPids: new Set(pids),
});

test('headed status requires a tmux client of the pane session in a Ghostty foreground group', async () => {
  const live = tmuxLive();
  const desktop = desktopWith([boundary('/dev/pts/20', 444, [444])]);
  const headed = fakeTmux({ 'agent-fable': { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 320)], clients: [client(444, '/dev/pts/20', 'fable-181744')] } });
  assert.equal(await terminalIsHeaded(live, headed, desktop), true);
  const nested = fakeTmux({ 'agent-fable': { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 320)], clients: [client(555, '/dev/pts/24', 'fable-181744')] } });
  assert.equal(await terminalIsHeaded(live, nested, desktop), false);
  const otherSession = fakeTmux({ 'agent-fable': { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 320), pane('fable-999999:@1.%1', '/dev/pts/8', 321)], clients: [client(444, '/dev/pts/20', 'fable-999999')] } });
  assert.equal(await terminalIsHeaded(live, otherSession, desktop), false, 'a client on a sibling session does not head this pane');
  const detached = fakeTmux({ 'agent-fable': { panes: [pane('fable-181744:@0.%0', '/dev/pts/7', 320)] } });
  assert.equal(await terminalIsHeaded(live, detached, desktop), false);
  assert.equal(await terminalIsHeaded(live, headed, { ...desktop, available: false, boundaries: [] }), false, 'compositor failure must fail closed');
});

test('headedness for a whole live set costs one inventory and returns each pane endpoint', async () => {
  const desktop = desktopWith([boundary('/dev/pts/20', 444, [444])]);
  const tmux = fakeTmux({
    'agent-claude-bedrock': {
      panes: [pane('spore-monitor:@3.%3', '/dev/pts/10', 149225), pane('claude-bedrock-r-519c4d44:@8.%8', '/dev/pts/1', 444718)],
      clients: [client(444, '/dev/pts/20', 'spore-monitor')],
    },
  });
  const rows: Array<readonly [string, LiveInfo]> = [
    ['renamed', tmuxLive({ pid: 149225, tty: '/dev/pts/10', tmux: 'claude-bedrock-113512:@3.%3' })],
    ['resumed', tmuxLive({ pid: 444718, tty: '/dev/pts/1', tmux: 'claude-bedrock-r-519c4d44:@8.%8' })],
    ['direct', tmuxLive({ pid: 444, tty: '/dev/pts/20', tmux: null })],
    ['gone', tmuxLive({ pid: 9, tty: '/dev/pts/77', tmux: 'x-1:@0.%0' })],
  ];
  const result = await headedTerminals(rows, desktop, tmux);
  assert.equal(tmux.calls.filter((c) => c.includes('list-panes')).length, 1);
  assert.equal(tmux.calls.filter((c) => c.includes('list-clients')).length, 1);
  assert.equal(result.get('renamed')?.headed, true);
  assert.equal(result.get('renamed')?.endpoint?.target, 'spore-monitor:@3.%3');
  assert.equal(result.get('resumed')?.headed, false, 'live but no visible client: detached');
  assert.equal(result.get('resumed')?.endpoint?.socket, 'agent-claude-bedrock');
  assert.equal(result.get('direct')?.headed, true);
  assert.deepEqual(result.get('gone'), { headed: false, endpoint: null });
});

test('direct PTY is headed only when its writer owns a Ghostty foreground group', async () => {
  const live = tmuxLive({ pid: 444, tty: '/dev/pts/20', tmux: null });
  const desktop = desktopWith([boundary('/dev/pts/20', 444, [444])]);
  const none = fakeTmux({});
  assert.equal(await terminalIsHeaded(live, none, desktop), true);
  assert.equal(await terminalIsHeaded({ ...live, pid: 555, tty: '/dev/pts/24' }, none, desktop), false);
});

// ------------------------------------------------------- registry-only live map

test('the live map comes from validated registry rows alone; agents --json only fills gaps', () => {
  const rows = new Map<string, RegistryInfo>([
    ['modern', registry(149225, 302946, {
      name: 'nvx-6c', status: 'busy', statusUpdatedAt: 1789905074974, cwd: '/home/example', startedAt: 1789893112134,
      tmux: 'spore-monitor:@3.%3', tty: '/dev/pts/10', home: '/home/example/.config/claude-bedrock/claude-config',
    })],
    ['legacy', registry(4321, 99, { home: '/home/example/.claude' })],
  ]);
  const bare = liveFromRegistry(rows);
  assert.equal(bare.size, 2, 'liveness never waits for the CLI');
  assert.deepEqual(
    { ...bare.get('modern') },
    {
      kind: 'interactive', state: 'busy', name: 'nvx-6c', cwd: '/home/example', startedAt: 1789893112134, statusUpdatedAt: 1789905074974,
      pid: 149225, procStart: 302946, tty: '/dev/pts/10', tmux: 'spore-monitor:@3.%3', messagingSocketPath: '/tmp/claude-owned.sock',
      version: 'fixture', home: '/home/example/.config/claude-bedrock/claude-config',
    },
  );
  assert.equal(bare.get('legacy')?.name, null);
  assert.equal(bare.get('legacy')?.state, null);
  const enriched = liveFromRegistry(rows, new Map([
    ['4321:99', { at: 1, name: 'nvx-77', state: 'idle', cwd: '/srv', startedAt: 5 }],
    ['149225:302946', { at: 1, name: 'stale-name', state: 'idle', cwd: '/elsewhere', startedAt: 1 }],
  ]));
  assert.equal(enriched.get('legacy')?.name, 'nvx-77');
  assert.equal(enriched.get('legacy')?.state, 'idle');
  assert.equal(enriched.get('legacy')?.cwd, '/srv');
  assert.equal(enriched.get('modern')?.name, 'nvx-6c', 'the registry row wins over enrichment');
  assert.equal(enriched.get('modern')?.state, 'busy');
});

test('registry rows carry name/status/cwd/startedAt and their config home; shared roots are read once', () => {
  const home = mkdtempSync(join(tmpdir(), 'tiller-registry-fields-'));
  try {
    const plain = join(home, '.claude', 'sessions');
    const alias = join(home, '.config', 'glaude', 'claude-config');
    mkdirSync(plain, { recursive: true });
    mkdirSync(alias, { recursive: true });
    symlinkSync(plain, join(alias, 'sessions'));
    writeFileSync(join(plain, 'a.json'), JSON.stringify({
      sessionId: 'sess-a', kind: 'interactive', pid: 101, procStart: 1001, name: 'nvx-01', status: 'idle',
      statusUpdatedAt: 1700000000000, cwd: '/work', startedAt: 1699999999000, tmux: 'claude-101010:@0.%0',
    }));
    const found = registryBySessionRoots(registrySearchRoots(home), () => 1001, () => '/dev/pts/3');
    const info = found.get('sess-a');
    assert.equal(info?.home, join(home, '.claude'), 'the canonical root, not the symlinked alias');
    assert.equal(info?.name, 'nvx-01');
    assert.equal(info?.status, 'idle');
    assert.equal(info?.statusUpdatedAt, 1700000000000);
    assert.equal(info?.cwd, '/work');
    assert.equal(info?.startedAt, 1699999999000);
    assert.equal(wrapperOf({ tmux: info!.tmux, name: info!.name, home: info!.home }), 'claude');
    const signature = registrySignature(registrySearchRoots(home), () => 1001, () => '/dev/pts/3');
    assert.match(signature, /^sess-a\|101\|1001\|idle\|1700000000000\|nvx-01\|claude-101010:@0\.%0$/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------- steer + echo

test('steerPane: Escape, C-u, then paste only once the prompt is back (or at 1.5 s)', async () => {
  const endpoint: ResolvedTmuxEndpoint = { socket: 'agent-fable', target: 'fable-181744:@0.%0', session: 'fable-181744', tty: '/dev/pts/7' };
  let clock = 0;
  const busy = '· Thinking… (2s)\n❯ \n';
  const ready = '⎿ Interrupted · What should Claude do instead?\n❯ \n';
  const runLog: string[] = [];
  let screens = [busy, busy, ready];
  const deps = {
    run: async (args: string[]) => {
      runLog.push(args.filter((a) => a !== '-L' && a !== 'agent-fable').join(' '));
      return args.includes('capture-pane') ? screens.shift() ?? ready : '';
    },
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
  };
  const result = await steerPane(endpoint, 'stop and summarise', deps);
  assert.equal(result.sawPrompt, true);
  assert.ok(result.readyAfterMs >= 400 && result.readyAfterMs < 1500, `waited ${result.readyAfterMs} ms`);
  assert.equal(runLog[0], 'send-keys -t fable-181744:@0.%0 Escape');
  assert.equal(runLog[1], 'send-keys -t fable-181744:@0.%0 C-u');
  assert.equal(runLog.filter((c) => c.startsWith('capture-pane')).length, 3);
  const tail = runLog.slice(-3);
  assert.match(tail[0], /^set-buffer -b tiller-[0-9a-f-]+ -- stop and summarise$/);
  assert.match(tail[1], /^paste-buffer -b tiller-[0-9a-f-]+ -p -d -t fable-181744:@0\.%0$/);
  assert.equal(tail[2], 'send-keys -t fable-181744:@0.%0 Enter');

  // Never ready: proceed at the 1.5 s ceiling anyway.
  clock = 0; screens = []; runLog.length = 0;
  const stuck = await steerPane(endpoint, 'x', { ...deps, run: async (args) => { runLog.push(args.join(' ')); return busy; } });
  assert.equal(stuck.sawPrompt, false);
  assert.ok(stuck.readyAfterMs >= 1500, `gave up at ${stuck.readyAfterMs} ms`);
  assert.ok(runLog.some((c) => c.includes('paste-buffer')));
});

test('promptReady recognises an idle Claude prompt and rejects a spinner', () => {
  assert.equal(promptReady('────\n❯ \n────\n  [62377305] bypass permissions on'), true);
  assert.equal(promptReady('✻ Crunched for 1m 49s · done\n\n❯ tl;dr\n\n· Befuddling… (1s)\n────\n❯ \n────'), false);
  assert.equal(promptReady('✻ Thinking… (esc to interrupt)\n❯ '), false);
  assert.equal(promptReady('$ some shell\n'), false);
});

test('terminal echo item shape, and the watcher dedupes the transcript row it announces', () => {
  const item = terminalEchoItem('hello there', 'c-123', false);
  assert.deepEqual(item, {
    id: 'terminal-c-123', type: 'userMessage', text: 'hello there', content: [{ type: 'text', text: 'hello there' }],
    clientId: 'c-123', terminalInjected: true, status: 'completed',
  });
  const steered = terminalEchoItem('now stop', undefined, true);
  assert.match(String(steered.id), /^terminal-[0-9a-f-]{36}$/);
  assert.equal(steered.steered, true);
  assert.equal('clientId' in steered, false);
  // consumeEcho only knows echoes registered by a real send; none here.
  assert.equal(consumeEcho('claude-x', 'hello there'), false);
});

test('lastPrompt is the newest real human line, first line only, capped at 120 chars', () => {
  const rows = [
    { type: 'user', message: { role: 'user', content: 'first prompt\nsecond line' } },
    { type: 'assistant', message: { model: 'claude-fable-5-1', content: [{ type: 'text', text: 'ok' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } },
    { type: 'user', message: { role: 'user', content: '<system-reminder>noise</system-reminder>' } },
    { type: 'user', isMeta: true, message: { role: 'user', content: 'meta row' } },
  ].map((r) => JSON.stringify(r)).join('\n');
  assert.equal(lastPromptFromTranscriptTail(rows), 'first prompt');
  const long = JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(300) } });
  assert.equal(lastPromptFromTranscriptTail(long)!.length, 120);
  assert.equal(lastPromptFromTranscriptTail('{"type":"assistant"}'), null);
});

// ------------------------------------------------------------ push watcher

test('the sessions watcher fires once per real change, debounced and rate-limited', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tiller-sessions-watch-'));
  try {
    const root = join(home, 'sessions');
    mkdirSync(root);
    let signature = 'a';
    const fired: Array<[string, number]> = [];
    let clock = 0;
    const watcher = startSessionsWatcher({
      roots: () => [root],
      signature: () => signature,
      onChange: (reason) => fired.push([reason, clock]),
      debounceMs: 20,
      minGapMs: 2000,
      tickMs: 30,
      now: () => clock,
    });
    assert.deepEqual(watcher.watchedRoots().length, 1);
    // Real waits are generous on purpose: the release gate runs this beside npm ci and builds
    // (a 120 ms budget flaked at 16:3x on 2026-09-20). The rate limit itself uses the injected clock.
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(fired, [], 'no change, no push — the tick alone is silent');
    signature = 'b';
    writeFileSync(join(root, '1.json'), '{}');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fired.length, 1, 'fs event + tick coalesce into one push');
    // The same signature again is not a change; a new one within the gap waits.
    // The deferred push is scheduled once, for (lastFire + minGap - now) = 1950 ms of real time; a
    // 300 ms check leaves 1.6 s of slack under load, and 2.2 s later it has fired exactly once more.
    signature = 'c';
    clock = 50;
    writeFileSync(join(root, '2.json'), '{}');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fired.length, 1, 'rate-limited to once per minGap');
    await new Promise((r) => setTimeout(r, 2200));
    assert.equal(fired.length, 2);
    watcher.stop();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('liveSessionsFromRows keeps registry name/status when a listing omits them', () => {
  const records = new Map<string, RegistryInfo>([['s', registry(321, 1234, { name: 'nvx-01', status: 'busy', cwd: '/w' })]]);
  const live = liveSessionsFromRows([{ sessionId: 's', kind: 'interactive', pid: 321 }], records);
  assert.equal(live.get('s')?.name, 'nvx-01');
  assert.equal(live.get('s')?.state, 'busy');
  assert.equal(live.get('s')?.cwd, '/w');
});

// A fixture inventory type check: the shape the resolver consumes.
const _inventoryShape: TmuxInventory = { at: 0, sockets: [], panes: [], clients: [] };
void _inventoryShape;

test('transcript tail scan finds a prompt buried under tool output, then reads only the appended delta', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-tail-'));
  try {
    const file = join(dir, 's.jsonl');
    const row = (o: unknown) => JSON.stringify(o) + '\n';
    const big = 'x'.repeat(50_000);
    let body = row({ type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } });
    body += row({ type: 'user', message: { role: 'user', content: 'buried prompt\nsecond line' } });
    body += row({ type: 'assistant', message: { model: 'claude-fable-5-1', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } });
    for (let i = 0; i < 12; i++) body += row({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: big }] } });
    body += '{"type":"assistant","message":{"model":"torn-in-progress"'; // no trailing newline: still being written
    writeFileSync(file, body);
    const first = await scanTranscriptTail(file);
    assert.equal(first.lastPrompt, 'buried prompt', 'walks back past 600 KB of tool output; skips the compaction summary');
    assert.equal(first.model, 'claude-fable-5-1');
    assert.ok(first.scannedTo < body.length, 'the torn last line is left for later');

    appendFileSync(file, ',"content":[{"type":"text","text":"done"}]}}\n' + row({ type: 'user', message: { role: 'user', content: 'and now this' } }));
    const second = await scanTranscriptTail(file, first);
    assert.equal(second.lastPrompt, 'and now this');
    assert.equal(second.model, 'torn-in-progress', 'the completed line is read on the next pass');
    assert.ok(second.scannedTo > first.scannedTo);
    const third = await scanTranscriptTail(file, second);
    assert.deepEqual({ ...third, mtimeMs: 0 }, { ...second, mtimeMs: 0 }, 'nothing appended, nothing changes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a watched transcript row that the helm already echoed is skipped once; everything else streams', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-watch-'));
  try {
    const file = join(dir, 't.jsonl');
    const chain: any[] = [];
    const grow = (...entries: any[]) => { chain.push(...entries); appendFileSync(file, entries.map((e) => JSON.stringify(e) + '\n').join('')); };
    const events: Array<{ method: string; item: any }> = [];
    const threadId = 'claude-watch-fixture';
    let live = true;
    writeFileSync(file, '');
    watchSession({
      threadId, sessionId: 'watch-fixture', bin: 'claude',
      emit: (method, params: any) => events.push({ method, item: params.item ?? params }),
      deps: { read: async (_id, offset = 0) => chain.slice(offset), isLive: async () => live, locate: () => file },
    });
    assert.equal(await pollWatchNow(threadId), true, 'baseline poll keeps the watch');
    assert.equal(events.length, 0);
    // The helm pasted "hello" and echoed it; the TUI writes the same row plus a reply.
    noteTerminalEcho(threadId, 'hello');
    grow(
      { type: 'user', message: { role: 'user', content: 'hello' } },
      { type: 'assistant', message: { model: 'claude-fable-5-1', content: [{ type: 'text', text: 'hi back' }] } },
    );
    assert.equal(kickWatch(threadId), true);
    assert.equal(watchBursting(threadId), true, 'a kick starts the one-second burst');
    await pollWatchNow(threadId);
    assert.deepEqual(events.map((e) => [e.method, e.item.type, e.item.text ?? e.item.content?.[0]?.text]),
      [['item/completed', 'agentMessage', 'hi back']], 'the echoed user row is not doubled');
    // A second identical prompt typed at the keyboard is genuine: only one echo was noted.
    grow({ type: 'user', message: { role: 'user', content: 'hello' } });
    await pollWatchNow(threadId);
    assert.equal(events.filter((e) => e.item.type === 'userMessage').length, 1);
    // The terminal lets go: the watch announces it and ends.
    live = false;
    grow({ type: 'user', message: { role: 'user', content: 'bye' } });
    assert.equal(await pollWatchNow(threadId), false);
    assert.deepEqual(events.at(-1), { method: 'tiller/claudeLive', item: { threadId, live: false } });
    assert.equal(kickWatch(threadId), false, 'nothing left to kick');
  } finally {
    stopWatch('claude-watch-fixture');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a watch armed before the transcript exists survives until the first prompt writes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-watch-new-'));
  try {
    const file = join(dir, 'later.jsonl');
    const chain: any[] = [];
    const events: any[] = [];
    const threadId = 'claude-watch-new';
    watchSession({
      threadId, sessionId: 'watch-new', bin: 'claude', emit: (method, params) => events.push([method, params]),
      deps: { read: async (_id, offset = 0) => chain.slice(offset), isLive: async () => true, locate: () => (chain.length ? file : null) },
    });
    assert.equal(await pollWatchNow(threadId), true, 'no transcript yet is not an error');
    chain.push({ type: 'user', message: { role: 'user', content: 'first' } });
    writeFileSync(file, JSON.stringify(chain[0]) + '\n');
    assert.equal(await pollWatchNow(threadId), true);
    chain.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'reply' }] } });
    appendFileSync(file, JSON.stringify(chain[1]) + '\n');
    await pollWatchNow(threadId);
    assert.deepEqual(events.map(([m, p]: any) => [m, p.item?.type]), [['item/completed', 'userMessage'], ['item/completed', 'agentMessage']],
      'armed before the transcript existed: everything it holds was written after, the first prompt included');
  } finally {
    stopWatch('claude-watch-new');
    rmSync(dir, { recursive: true, force: true });
  }
});


test('a wrapper-home transcript is linked into ~/.claude/projects on demand', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, lstatSync, readlinkSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { ensureSharedTranscript, findTranscript } = await import('./sessions.js');
  const home = mkdtempSync(join(tmpdir(), 'tiller-share-'));
  const sid = '11111111-2222-4333-8444-555555555555';
  const wrapperProjects = join(home, '.config', 'claude-bedrock', 'claude-config', 'projects', '-home-me');
  mkdirSync(join(home, '.config', 'claude-bedrock', 'claude-config', 'sessions'), { recursive: true });
  mkdirSync(wrapperProjects, { recursive: true });
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  writeFileSync(join(wrapperProjects, sid + '.jsonl'), '{"type":"user"}\n');
  assert.equal(findTranscript(sid, home), join(wrapperProjects, sid + '.jsonl'));
  assert.equal(ensureSharedTranscript(sid, home), join(wrapperProjects, sid + '.jsonl'));
  const linked = join(home, '.claude', 'projects', '-home-me', sid + '.jsonl');
  assert.ok(lstatSync(linked).isSymbolicLink());
  assert.equal(readlinkSync(linked), join(wrapperProjects, sid + '.jsonl'));
  // idempotent (the shared link is now the first hit), and an unknown session links nothing
  assert.equal(ensureSharedTranscript(sid, home), linked);
  assert.ok(lstatSync(linked).isSymbolicLink());
  assert.equal(ensureSharedTranscript('deadbeef-0000-4000-8000-000000000000', home), null);
});

test('terminal injection text: the user text, then one "Attached image" line per upload (owner 2026-09-20)', () => {
  assert.equal(terminalInjectionText('look at this', []), 'look at this');
  assert.equal(
    terminalInjectionText('look at this', [{ path: '/home/example/.local/state/tiller/uploads/a.jpg', name: 'photo.jpg' }, { path: '/x/b.pdf' }]),
    'look at this\n\nAttached image "photo.jpg": /home/example/.local/state/tiller/uploads/a.jpg\nAttached image: /x/b.pdf',
  );
  // Files alone are a valid write; a quote in the name cannot break the line.
  assert.equal(terminalInjectionText('   ', [{ path: '/x/c.png', name: 'say "hi".png' }]), 'Attached image "say _hi_.png": /x/c.png');
  assert.equal(terminalInjectionText('', []), '');
});

test('terminal echo item carries the attached uploads as localImage parts so the phone renders thumbnails', () => {
  const item = terminalEchoItem('see', 'c-9', false, ['/u/a.jpg']);
  assert.deepEqual(item.content, [{ type: 'text', text: 'see' }, { type: 'localImage', path: '/u/a.jpg' }]);
  assert.equal(item.text, 'see');
});

test('appended-bytes tail: torn last line waits for the rest, junk lines are dropped', () => {
  const a = splitJsonlChunk('', '{"type":"user","uuid":"u1"}\n{"type":"assis');
  assert.deepEqual(a.entries.map((e) => e.uuid), ['u1']);
  assert.equal(a.remainder, '{"type":"assis');
  const b = splitJsonlChunk(a.remainder, 'tant","uuid":"u2"}\nnot json\n');
  assert.deepEqual(b.entries.map((e) => e.uuid), ['u2']);
  assert.equal(b.remainder, '');
});

test('a watch reads only the appended bytes and survives a row written in two pieces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-watch-tail-'));
  try {
    const file = join(dir, 'tail.jsonl');
    const events: any[] = [];
    const threadId = 'claude-watch-tail';
    writeFileSync(file, JSON.stringify({ type: 'user', uuid: 'h0', message: { role: 'user', content: 'old' } }) + '\n');
    watchSession({
      threadId, sessionId: 'watch-tail', bin: 'claude', emit: (method, params: any) => events.push([method, params.item?.type, params.item?.text]),
      deps: { read: async () => { throw new Error('the tail must not call the SDK'); }, isLive: async () => true, locate: () => file },
    });
    assert.equal(await pollWatchNow(threadId), true);
    assert.equal(events.length, 0, 'the baseline is the current end of the file; the old row is not replayed');
    const row = JSON.stringify({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'streamed' }] } }) + '\n';
    appendFileSync(file, row.slice(0, 20));
    await pollWatchNow(threadId);
    assert.equal(events.length, 0, 'half a line is not a row yet');
    appendFileSync(file, row.slice(20));
    await pollWatchNow(threadId);
    assert.deepEqual(events, [['item/completed', 'agentMessage', 'streamed']]);
    // The same uuid again (a hydration overlap would look like this) is not shown twice.
    appendFileSync(file, row);
    await pollWatchNow(threadId);
    assert.equal(events.length, 1);
  } finally {
    stopWatch('claude-watch-tail');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a session-list refresh after one transcript grew opens only that transcript', async () => {
  // Counted at the syscall wrapper both the SDK and the index use: the old
  // listSessions() refresh opened every transcript in the store each time.
  const fs = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const { browseSessions, forgetSessionList, stopSessionListWatch } = await import('./sessions.js');
  const home = mkdtempSync(join(tmpdir(), 'tiller-browse-'));
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const realOpen = fs.promises.open;
  const opened: string[] = [];
  try {
    const projects = join(home, '.claude', 'projects');
    for (let d = 0; d < 20; d++) {
      mkdirSync(join(projects, `-p${d}`), { recursive: true });
      for (let f = 0; f < 25; f++) {
        const id = `${String(d * 25 + f).padStart(8, '0')}-1111-4111-8111-111111111111`;
        writeFileSync(join(projects, `-p${d}`, `${id}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: `task ${d}.${f}` } }) + '\n');
      }
    }
    mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
    process.env.HOME = home;
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    (fs.promises as any).open = (file: any, ...rest: any[]) => {
      if (String(file).startsWith(projects)) opened.push(String(file));
      return (realOpen as any)(file, ...rest);
    };
    syncBuiltinESMExports();
    forgetSessionList();
    assert.equal((await browseSessions(1000)).length, 500);
    assert.equal(opened.length, 500, 'the first listing reads every transcript once');
    opened.length = 0;
    const grown = join(projects, '-p3', '00000077-1111-4111-8111-111111111111.jsonl');
    appendFileSync(grown, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } }) + '\n');
    forgetSessionList();
    const rows = await browseSessions(1000);
    assert.deepEqual(opened, [grown]);
    assert.equal(rows[0].sessionId, '00000077-1111-4111-8111-111111111111');
  } finally {
    (fs.promises as any).open = realOpen;
    syncBuiltinESMExports();
    stopSessionListWatch();
    forgetSessionList();
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
    rmSync(home, { recursive: true, force: true });
  }
});

// ------------------------------------------------ live watch (review 2026-10-10 F4)

/** A throwaway HOME whose ~/.claude holds the transcripts the SDK and the locator read. */
async function withClaudeHome(run: (home: string, projectDir: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'tiller-watch-home-'));
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const projectDir = join(home, '.claude', 'projects', '-tmp-watch');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  try {
    await run(home, projectDir);
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
    rmSync(home, { recursive: true, force: true });
  }
}

/** A transcript writer shaped like Claude Code's (linked uuids, one block per row). */
function transcript(file: string, sessionId: string) {
  let last: string | null = null;
  let n = 0;
  writeFileSync(file, '');
  return (type: 'user' | 'assistant', text: string) => {
    const uuid = `${sessionId.slice(0, 8)}-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    appendFileSync(file, JSON.stringify({
      parentUuid: last, isSidechain: false, type, uuid, sessionId, cwd: '/tmp', timestamp: new Date().toISOString(),
      message: type === 'user' ? { role: 'user', content: text } : { role: 'assistant', model: 'm', content: [{ type: 'text', text }] },
    }) + '\n');
    last = uuid;
  };
}

const textOf = (item: any) => item?.text ?? item?.content?.[0]?.text;

test('a re-read of a watched live thread returns the rows written since it was opened (F4 A)', async () => {
  const { hydrateSession, catchUpWatch } = await import('./sessions.js');
  const { ClaudeEngine } = await import('./claude.js');
  await withClaudeHome(async (_home, dir) => {
    const sid = '0a0a0a0a-1111-4111-8111-111111111111';
    const tid = `claude-${sid}`;
    const write = transcript(join(dir, `${sid}.jsonl`), sid);
    write('user', 'first prompt');
    write('assistant', 'first reply');
    const engine = new ClaudeEngine(null);
    const disk = await hydrateSession(tid, sid);
    engine.primeThread(tid, { items: disk!.items, cwd: disk!.cwd, name: disk!.title });
    const events: any[] = [];
    try {
      watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit: engine.watchSink((_m, p) => events.push(p.item)), deps: { isLive: async () => true } });
      for (const text of ['live 1', 'live 2', 'live 3']) write('assistant', text);
      await catchUpWatch(tid);
      const reread = (engine.resumeThread(tid).turns as any[]).flatMap((turn) => turn.items);
      assert.deepEqual(reread.map(textOf), ['first prompt', 'first reply', 'live 1', 'live 2', 'live 3']);
      // Each row is named by its transcript entry (claude.ts transcriptIds), however it was read.
      const entry = (n: number) => `${sid.slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
      assert.deepEqual(reread.map((item) => item.id),
        [`${tid}-u-${entry(1)}`, ...[2, 3, 4, 5].map((n) => `${tid}-e-${entry(n)}-0`)], 'one id per row across hydration and tail');
      assert.deepEqual(events.map(textOf), ['live 1', 'live 2', 'live 3']);
    } finally {
      stopWatch(tid, { forget: true });
    }
  });
});

test('a busy watched thread keeps streaming past 30 minutes; a watch re-armed after it stopped continues without replaying (F4 B)', async () => {
  const { hydrateSession } = await import('./sessions.js');
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  await withClaudeHome(async (_home, dir) => {
    const sid = '0b0b0b0b-1111-4111-8111-111111111111';
    const tid = `claude-${sid}`;
    const write = transcript(join(dir, `${sid}.jsonl`), sid);
    write('user', 'first prompt');
    write('assistant', 'first reply');
    const emitted: Array<[string, string]> = [];
    const emit = (_m: string, p: any) => { if (p?.item) emitted.push([p.item.id, textOf(p.item)]); };
    try {
      await hydrateSession(tid, sid);
      watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit, deps: { isLive: async () => true } });
      for (const text of ['live 1', 'live 2', 'live 3']) write('assistant', text);
      await pollWatchNow(tid);
      skew = 31 * 60_000;
      write('assistant', 'after 31 minutes');
      assert.equal(await pollWatchNow(tid), true, 'the watch is leased, not timed out');
      assert.deepEqual(emitted.map(([, text]) => text), ['live 1', 'live 2', 'live 3', 'after 31 minutes']);
      // Stopped (evicted, or the helm re-resumes after a reconnect); rows keep coming.
      stopWatch(tid);
      write('assistant', 'while unwatched');
      emitted.length = 0;
      watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit, deps: { isLive: async () => true } });
      await pollWatchNow(tid);
      // The 7th entry, named by its own uuid (claude.ts transcriptIds).
      assert.deepEqual(emitted, [[`${tid}-e-${sid.slice(0, 8)}-0000-4000-8000-${String(7).padStart(12, '0')}-0`, 'while unwatched']],
        'only what is new, under its own id');
    } finally {
      Date.now = realNow;
      stopWatch(tid, { forget: true });
    }
  });
});

test('a watch armed without a hydration delivers rows written before its first tick (F4 C)', async () => {
  await withClaudeHome(async (_home, dir) => {
    const sid = '0c0c0c0c-1111-4111-8111-111111111111';
    const tid = `claude-${sid}`;
    const write = transcript(join(dir, `${sid}.jsonl`), sid);
    write('user', 'p');
    write('assistant', 'r');
    const texts: string[] = [];
    try {
      watchSession({ threadId: tid, sessionId: sid, bin: 'claude', emit: (_m, p: any) => { if (p?.item) texts.push(textOf(p.item)); }, deps: { isLive: async () => true } });
      write('assistant', 'written before the first poll');
      await pollWatchNow(tid);
      write('assistant', 'written after');
      await pollWatchNow(tid);
      assert.deepEqual(texts, ['written before the first poll', 'written after'], 'history before the arm is not replayed; nothing after it is lost');
    } finally {
      stopWatch(tid, { forget: true });
    }
  });
});

test('the least recently opened thread yields its watch slot, keeps its cursor, and an idle watch lapses after its lease', async () => {
  const { MAX_WATCHES, WATCH_LEASE_MS, hasWatch } = await import('./sessions.js');
  assert.ok(MAX_WATCHES >= 8);
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  await withClaudeHome(async (_home, dir) => {
    const ids = Array.from({ length: MAX_WATCHES + 1 }, (_, n) => `0d0d0d${String(n).padStart(2, '0')}-1111-4111-8111-111111111111`);
    const writers = ids.map((sid) => transcript(join(dir, `${sid}.jsonl`), sid));
    const seen: Record<string, string[]> = {};
    const arm = (sid: string) => watchSession({
      threadId: `claude-${sid}`, sessionId: sid, bin: 'claude', deps: { isLive: async () => true },
      emit: (_m, p: any) => { if (p?.item) (seen[sid] ??= []).push(textOf(p.item)); },
    });
    try {
      for (const [n, sid] of ids.slice(0, MAX_WATCHES).entries()) { skew = n; arm(sid); }
      skew = 100;
      arm(ids[0]); // re-opened: now the most recently touched
      skew = 200;
      arm(ids[MAX_WATCHES]);
      assert.equal(hasWatch(`claude-${ids[1]}`), false, 'the least recently opened thread gave up its slot');
      assert.equal(hasWatch(`claude-${ids[0]}`), true);
      assert.equal(hasWatch(`claude-${ids[MAX_WATCHES]}`), true);
      writers[1]('assistant', 'while evicted');
      arm(ids[1]);
      await pollWatchNow(`claude-${ids[1]}`);
      assert.deepEqual(seen[ids[1]], ['while evicted'], 'the evicted thread resumes at its cursor');

      // No opens and no rows for longer than the lease: the tail ends quietly, cursor kept.
      skew = 300 + WATCH_LEASE_MS + 1;
      assert.equal(await pollWatchNow(`claude-${ids[2]}`), false);
      writers[2]('assistant', 'after the lease');
      arm(ids[2]);
      await pollWatchNow(`claude-${ids[2]}`);
      assert.deepEqual(seen[ids[2]], ['after the lease']);
    } finally {
      Date.now = realNow;
      for (const sid of ids) stopWatch(`claude-${sid}`, { forget: true });
    }
  });
});

test('pending terminal echoes match after long busy turns and normalize CR and trailing whitespace', () => {
  noteTerminalEcho('echo-busy', 'one  \ntwo\n', 100);
  assert.equal(consumeEcho('echo-busy', 'one\rtwo', 10 * 60_000), true);
  assert.equal(consumeEcho('echo-busy', 'one\ntwo', 10 * 60_000), false);
  for (let i = 0; i < 21; i++) noteTerminalEcho('echo-bounded', String(i), 100);
  assert.equal(consumeEcho('echo-bounded', '0', 200), false);
  assert.equal(consumeEcho('echo-bounded', '20', 200), true);
  // A prompt queued behind a 40-minute subagent still finds its echo; one past the window does not.
  assert.equal(consumeEcho('echo-bounded', '19', 40 * 60_000), true);
  assert.equal(consumeEcho('echo-bounded', '18', 100 + ECHO_PENDING_MS), false);
});

test('Claude terminal client IDs coalesce concurrent retries and preserve uncertain deliveries', async () => {
  const { claudeTerminalDelivery } = await import('./sessions.js');
  const info = terminalInfo(null);
  let attempts = 0;
  let release!: () => void;
  const send = () => claudeTerminalDelivery('delivery-fixture', 'hello', { clientId: 'send' }, false, async submitting => {
    attempts++; submitting(); await new Promise<void>(resolve => { release = resolve; }); return info;
  });
  const first = send(), second = send();
  await Promise.resolve();
  assert.equal(attempts, 1);
  release();
  assert.deepEqual(await first, info);
  assert.deepEqual(await second, info);
  await assert.rejects(claudeTerminalDelivery('delivery-fixture', 'different', { clientId: 'send' }, false, async () => info), /already used/);
  let failed = 0;
  const uncertain = () => claudeTerminalDelivery('delivery-fixture', 'hello', { clientId: 'uncertain' }, true, async submitting => {
    failed++; submitting(); throw Error('connection lost after paste');
  });
  await assert.rejects(uncertain(), /connection lost/);
  await assert.rejects(uncertain(), /connection lost/);
  assert.equal(failed, 1);
  let safeAttempts = 0;
  const safe = () => claudeTerminalDelivery('delivery-fixture', 'hello', { clientId: 'safe' }, false, async () => {
    safeAttempts++; if (safeAttempts === 1) throw Error('no live pane'); return info;
  });
  await assert.rejects(safe(), /no live pane/);
  assert.deepEqual(await safe(), info);
  assert.equal(safeAttempts, 2);
});

test('a matched transcript echo updates the original item ID and retains attachment metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-echo-item-'));
  const file = join(dir, 'fixture.jsonl');
  const threadId = 'claude-echo-canonical';
  const items: any[] = [];
  writeFileSync(file, '');
  try {
    watchSession({ threadId, sessionId: 'fixture', bin: 'claude', emit: (_method, params: any) => { if (params.item) items.push(params.item); },
      deps: { locate: () => file, isLive: async () => true } });
    const echo = terminalEchoItem('one\ntwo', 'client-echo', false, ['/tmp/image.png']);
    noteTerminalEcho(threadId, 'one\ntwo', Date.now() - 60_000, echo);
    appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'canonical', message: { content: 'one\rtwo  ' } }) + '\n');
    await pollWatchNow(threadId);
    assert.equal(items.length, 1);
    assert.equal(items[0].id, echo.id);
    assert.equal(items[0].clientId, 'client-echo');
    assert.deepEqual(items[0].content[1], { type: 'localImage', path: '/tmp/image.png' });
  } finally { stopWatch(threadId, { forget: true }); rmSync(dir, { recursive: true, force: true }); }
});

test('derived registry names defer to a real transcript title', async () => {
  const { liveAgentName } = await import('./sessions.js');
  assert.equal(liveAgentName({ name: 'nvx-ed', nameSource: 'derived' }, 'Improve laptop sessions'), null);
  assert.equal(liveAgentName({ name: 'My agent', nameSource: 'user' }, 'Improve laptop sessions'), 'My agent');
  assert.equal(liveAgentName({ name: 'nvx-ed', nameSource: 'derived' }, 'nvx-ed'), 'nvx-ed');
});

test('inventory watches project directories and ignores their nested transcript storage', async () => {
  const { startSessionListWatch, stopSessionListWatch, sessionListState } = await import('./sessions.js');
  const dir = mkdtempSync(join(tmpdir(), 'tiller-project-watch-'));
  mkdirSync(join(dir, 'project', 'session', 'subagents'), { recursive: true });
  for (let i = 0; i < 100; i++) writeFileSync(join(dir, 'project', 'session', 'subagents', `${i}.jsonl`), '{}\n');
  try {
    assert.equal(startSessionListWatch([dir]), true);
    assert.equal(sessionListState().watcherCount, 2, 'one projects root plus one project, regardless of nested files');
    mkdirSync(join(dir, 'new-project'));
    const deadline = Date.now() + 3000;
    while (sessionListState().watcherCount !== 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sessionListState().watcherCount, 3, 'new project directories are watched');
  } finally { stopSessionListWatch(); rmSync(dir, { recursive: true, force: true }); }
});

test('a live wrapper row gets title size and timestamp from its actual transcript', async () => {
  const { liveSessionRow } = await import('./sessions.js');
  const { statSync, lstatSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'tiller-live-row-'));
  const sid = '11111111-2222-4333-8444-555555555555';
  const projects = join(home, '.config', 'claude-bedrock', 'claude-config', 'projects', 'project');
  mkdirSync(projects, { recursive: true });
  mkdirSync(join(home, '.config', 'claude-bedrock', 'claude-config', 'sessions'));
  const file = join(projects, sid + '.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'user', cwd: '/tmp/project', message: { content: 'Improve laptop inventory titles' } }) + '\n');
  try {
    const row = await liveSessionRow(sid, tmuxLive({ name: 'nvx-ed', nameSource: 'derived', startedAt: 100 }), home);
    assert.equal(row.title, 'Improve laptop inventory titles');
    assert.equal(row.size, statSync(file).size);
    assert.equal(row.updatedAt, Math.floor(statSync(file).mtimeMs / 1000));
    assert.equal(row.cwd, '/tmp/project');
    assert.ok(lstatSync(join(home, '.claude', 'projects', 'project', sid + '.jsonl')).isSymbolicLink());
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('live Claude completion and input notices come only from appended rows and survive rearming', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tiller-claude-notices-'));
  const file = join(dir, 'fixture.jsonl');
  const tid = 'claude-notice-fixture';
  const notices: Array<{ method: string; params: any }> = [];
  const append = (entry: any) => appendFileSync(file, JSON.stringify(entry) + '\n');
  writeFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'old', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'historical' }] } }) + '\n');
  const arm = () => watchSession({ threadId: tid, sessionId: 'fixture', bin: 'claude',
    emit: (method, params) => { if (method === 'turn/completed' || method === 'tiller/inputRequested') notices.push({ method, params }); },
    deps: { locate: () => file, isLive: async () => true } });
  try {
    arm(); await pollWatchNow(tid);
    assert.equal(notices.length, 0);
    append({ type: 'user', uuid: 'new-turn', message: { content: 'hello' } });
    append({ type: 'assistant', uuid: 'question', message: { content: [{ type: 'tool_use', id: 'ask-one', name: 'AskUserQuestion', input: {} }] } });
    append({ type: 'assistant', uuid: 'final', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'finished' }] } });
    await pollWatchNow(tid);
    assert.deepEqual(notices.map(event => event.method), ['tiller/inputRequested', 'turn/completed']);
    assert.deepEqual(notices[1].params.turn, { id: 'new-turn', status: 'completed' });
    stopWatch(tid); arm(); await pollWatchNow(tid);
    assert.equal(notices.length, 2, 'cursor rearming never replays completion');
  } finally { stopWatch(tid, { forget: true }); rmSync(dir, { recursive: true, force: true }); }
});


test('inventory selection releases background watches and preserves explicitly opened sessions', async () => {
  const { hasWatch, retainBackgroundWatches } = await import('./sessions.js');
  const ids = ['claude-bg-selected', 'claude-bg-old', 'claude-open-selected'];
  try {
    for (const [i, id] of ids.entries()) watchSession({ threadId: id, sessionId: id.slice(7), bin: 'claude',
      emit: () => {}, background: i < 2, deps: { locate: () => null, isLive: async () => true } });
    retainBackgroundWatches(new Set([ids[0]]));
    assert.equal(hasWatch(ids[0]), true);
    assert.equal(hasWatch(ids[1]), false);
    assert.equal(hasWatch(ids[2]), true);
  } finally { for (const id of ids) stopWatch(id, { forget: true }); }
});
