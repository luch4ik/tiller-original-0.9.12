import assert from 'node:assert/strict';
import test from 'node:test';
import {
  desktopHasForegroundProcess,
  desktopProcessFromStat,
  desktopSnapshotFromState,
  inspectDesktopSessions,
  type DesktopProcess,
  type DesktopTmuxClient,
  compositorCandidates,
  windowsFromProcesses,
} from './desktopSessions.js';

function proc(
  pid: number,
  ppid: number,
  pgrp: number,
  ttyNumber: number,
  foregroundPgrp: number,
  comm: string,
  tty = `/dev/pts/${ttyNumber}`,
): DesktopProcess {
  return {
    pid,
    ppid,
    pgrp,
    session: pgrp,
    ttyNumber,
    foregroundPgrp,
    tty,
    comm,
    executable: comm === 'codex' ? '/opt/codex' : null,
  };
}

test('desktop stat parser preserves tty and foreground process-group identity', () => {
  const fields = ['S', '10', '20', '30', '34817', '40', '0'];
  const row = desktopProcessFromStat(
    `123 (tmux: client) ${fields.join(' ')}`,
    '/dev/pts/20',
    '/usr/bin/tmux',
  );
  assert.deepEqual(row, {
    pid: 123,
    ppid: 10,
    pgrp: 20,
    session: 30,
    ttyNumber: 34817,
    foregroundPgrp: 40,
    tty: '/dev/pts/20',
    comm: 'tmux: client',
    executable: '/usr/bin/tmux',
  });
});

test('Ghostty surface boundaries count four Codex, one Claude, and one idle terminal', () => {
  const rows = [
    // Five surfaces in the shared Ghostty process: four foreground Codex
    // groups and one shell that owns its own foreground group.
    proc(101, 10, 101, 1, 201, 'zsh'),
    proc(102, 10, 102, 2, 202, 'zsh'),
    proc(103, 10, 103, 3, 203, 'zsh'),
    proc(104, 10, 104, 4, 204, 'zsh'),
    proc(105, 10, 105, 5, 105, 'zsh'),
    proc(201, 101, 201, 1, 201, 'codex'),
    proc(202, 102, 202, 2, 202, 'codex'),
    proc(203, 103, 203, 3, 203, 'codex'),
    proc(204, 104, 204, 4, 204, 'codex'),
    // A dedicated Ghostty surface whose foreground process is a tmux client.
    proc(301, 30, 301, 20, 301, 'tmux: client'),
    // This attached tmux client is nested under Codex on a newly allocated
    // PTY. It is deliberately outside every Ghostty surface tty/fg group.
    proc(999, 201, 999, 24, 999, 'tmux: client'),
  ];
  const processes = new Map(rows.map((row) => [row.pid, row]));
  const clients = new Map<number, DesktopTmuxClient>([
    [301, { pid: 301, tty: '/dev/pts/20', wrapper: 'claude' }],
    [999, { pid: 999, tty: '/dev/pts/24', wrapper: 'claude' }],
  ]);
  const windows = [
    ...Array.from({ length: 5 }, () => ({ app_id: 'com.mitchellh.ghostty', pid: 10 })),
    { app_id: 'com.mitchellh.ghostty', pid: 30 },
    { app_id: 'unrelated.app', pid: 50 },
  ];

  const snapshot = desktopSnapshotFromState(windows, processes, clients);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.ghosttyWindows, 6);
  assert.equal(snapshot.agentCount, 5);
  assert.equal(snapshot.idleTerminalCount, 1);
  assert.deepEqual(
    snapshot.headedAgents.map(({ engine, wrapper }) => ({ engine, wrapper })),
    [
      { engine: 'codex', wrapper: 'codex' },
      { engine: 'codex', wrapper: 'codex' },
      { engine: 'codex', wrapper: 'codex' },
      { engine: 'codex', wrapper: 'codex' },
      { engine: 'claude', wrapper: 'claude' },
    ],
  );
  assert.equal(desktopHasForegroundProcess(snapshot, 301, '/dev/pts/20'), true);
  assert.equal(desktopHasForegroundProcess(snapshot, 999, '/dev/pts/24'), false);
});

test('Niri inventory failure is distinguishable from a verified zero', async () => {
  const failed = await inspectDesktopSessions({
    windows: async () => { throw new Error('no compositor'); },
    processes: () => new Map(),
    tmuxClients: async () => new Map(),
  });
  assert.deepEqual(
    {
      available: failed.available,
      ghosttyWindows: failed.ghosttyWindows,
      agentCount: failed.agentCount,
      idleTerminalCount: failed.idleTerminalCount,
    },
    { available: false, ghosttyWindows: null, agentCount: null, idleTerminalCount: null },
  );

  const zero = desktopSnapshotFromState([], new Map(), new Map());
  assert.deepEqual(
    {
      available: zero.available,
      ghosttyWindows: zero.ghosttyWindows,
      agentCount: zero.agentCount,
      idleTerminalCount: zero.idleTerminalCount,
    },
    { available: true, ghosttyWindows: 0, agentCount: 0, idleTerminalCount: 0 },
  );
});

test('Hyprland class inventory retains exact foreground process boundaries', () => {
  const rows = [proc(101, 10, 101, 1, 201, 'zsh'), proc(201, 101, 201, 1, 201, 'codex')];
  const snapshot = desktopSnapshotFromState(
    [{ class: 'com.mitchellh.ghostty', pid: 10 }, { class: 'browser', pid: 20 }],
    new Map(rows.map(row => [row.pid, row])), new Map(),
  );
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.ghosttyWindows, 1);
  assert.equal(snapshot.agentCount, 1);
  assert.equal(desktopHasForegroundProcess(snapshot, 201, '/dev/pts/1'), true);
  assert.equal(desktopHasForegroundProcess(snapshot, 201, '/dev/pts/2'), false);
});

test('compositor discovery tries the live Hyprland instance even when the service env is stale', () => {
  const env = { HYPRLAND_INSTANCE_SIGNATURE: 'stale_1', PATH: '/usr/bin' } as NodeJS.ProcessEnv;
  const rows = compositorCandidates(env, ['fresh_2', 'stale_1', 'older_0'], []);
  assert.deepEqual(rows.map((row) => `${row.command}:${row.command === 'hyprctl' ? row.env.HYPRLAND_INSTANCE_SIGNATURE : row.env.NIRI_SOCKET ?? '-'}`),
    ['hyprctl:stale_1', 'hyprctl:fresh_2', 'hyprctl:older_0', 'niri:-']);
  // No Hyprland anywhere: niri first, with any discovered socket pinned.
  const niriFirst = compositorCandidates({} as NodeJS.ProcessEnv, [], ['/run/user/1000/niri.wayland-1.sock']);
  assert.equal(niriFirst[0].command, 'niri');
  assert.equal(niriFirst[0].env.NIRI_SOCKET, '/run/user/1000/niri.wayland-1.sock');
});

test('without a compositor, Ghostty processes stand in for surfaces', () => {
  const processes = new Map<number, DesktopProcess>([
    [10, { pid: 10, ppid: 1, pgrp: 10, session: 10, ttyNumber: 0, foregroundPgrp: 0, tty: null, comm: 'ghostty', executable: '/usr/bin/ghostty' }],
    [11, { pid: 11, ppid: 10, pgrp: 11, session: 11, ttyNumber: 34822, foregroundPgrp: 11, tty: '/dev/pts/6', comm: 'tmux: client', executable: '/usr/bin/tmux' }],
    [12, { pid: 12, ppid: 1, pgrp: 12, session: 12, ttyNumber: 0, foregroundPgrp: 0, tty: null, comm: 'kitty', executable: '/usr/bin/kitty' }],
  ]);
  const windows = windowsFromProcesses(processes);
  assert.deepEqual(windows, [{ app_id: 'ghostty', pid: 10 }]);
  const snapshot = desktopSnapshotFromState(windows, processes, new Map([[11, { pid: 11, tty: '/dev/pts/6', wrapper: 'claude-bedrock' }]]));
  assert.equal(snapshot.available, true);
  assert.deepEqual(snapshot.headedAgents.map((agent) => `${agent.engine}:${agent.wrapper}:${agent.pid}`), ['claude:claude-bedrock:11']);
});
