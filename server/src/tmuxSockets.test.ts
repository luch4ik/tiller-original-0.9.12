import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import {
  boundUnixSocketPaths,
  clientsOfPane,
  liveTmuxSockets,
  matchTmuxPane,
  paneOwnsProcess,
  parentPidFromStat,
  parseClientTable,
  parsePaneTable,
  tmuxArgs,
  tmuxInventory,
  wrapperFromSocket,
} from './tmuxSockets.js';

test('dead socket files are skipped without a spawn; live servers and unreadable /proc keep them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tiller-tmux-sockets-'));
  const server = createServer();
  try {
    await new Promise<void>((resolve) => server.listen(join(root, 'agent-codex-live'), resolve));
    // A plain file is not a socket; a dead socket is one nothing is bound to.
    writeFileSync(join(root, 'agent-codex-file'), '');
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(join(root, 'agent-codex-dead'), resolve));
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    // node unlinks on close; recreate the dead file as tmux leaves it.
    const stale = createServer();
    await new Promise<void>((resolve) => stale.listen(join(root, 'agent-codex-stale'), resolve));
    const bound = boundUnixSocketPaths();
    assert.ok(bound && bound.has(join(root, 'agent-codex-live')));
    assert.ok(bound && bound.has(join(root, 'agent-codex-stale')));
    const accept = (name: string) => name.startsWith('agent-codex');
    assert.deepEqual(liveTmuxSockets(root, accept).sort(), ['agent-codex-live', 'agent-codex-stale']);
    // A synthetic bound set: only the entries in it survive.
    assert.deepEqual(liveTmuxSockets(root, accept, new Set([join(root, 'agent-codex-stale')])), ['agent-codex-stale']);
    // No bound list at all: every socket file is a candidate again.
    assert.deepEqual(liveTmuxSockets(root, accept, null).sort(), ['agent-codex-live', 'agent-codex-stale']);
    assert.deepEqual(liveTmuxSockets(root, () => false), []);
    await new Promise<void>((resolve) => stale.close(() => resolve()));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('the bound list parses the kernel table shape and tolerates a missing file', () => {
  const root = mkdtempSync(join(tmpdir(), 'tiller-tmux-sockets-'));
  try {
    const table = join(root, 'unix');
    writeFileSync(table, [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12345 /tmp/tmux-1000/agent-codex-bedrock',
      '0000000000000000: 00000002 00000000 00000000 0001 03 12346',
      '0000000000000000: 00000002 00000000 00010000 0001 01 12347 @/tmp/.X11-unix/X0',
      '',
    ].join('\n'));
    const bound = boundUnixSocketPaths(table);
    assert.deepEqual(bound && [...bound], ['/tmp/tmux-1000/agent-codex-bedrock']);
    assert.equal(boundUnixSocketPaths(join(root, 'missing')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pane and client tables parse the fixed formats and drop malformed rows', () => {
  const panes = parsePaneTable('agent-claude-bedrock', [
    'spore-monitor:@3.%3\t/dev/pts/10\t149225\tspore-monitor\t%3',
    'claude-bedrock-r-519c4d44:@8.%8\t/dev/pts/1\t444718\tclaude-bedrock-r-519c4d44\t%8',
    'broken line without tabs',
    'x:@1.%1\tnot-a-tty\tabc\tx\t%1',
    '',
  ].join('\n'));
  assert.deepEqual(panes, [
    { socket: 'agent-claude-bedrock', session: 'spore-monitor', target: 'spore-monitor:@3.%3', paneId: '%3', tty: '/dev/pts/10', pid: 149225 },
    { socket: 'agent-claude-bedrock', session: 'claude-bedrock-r-519c4d44', target: 'claude-bedrock-r-519c4d44:@8.%8', paneId: '%8', tty: '/dev/pts/1', pid: 444718 },
    { socket: 'agent-claude-bedrock', session: 'x', target: 'x:@1.%1', paneId: '%1', tty: null, pid: null },
  ]);
  const clients = parseClientTable(null, '445119\t/dev/pts/2\tclaude-bedrock-r-519c4d44\n0\t/dev/pts/3\tx\n\n12\t\t\n');
  assert.deepEqual(clients, [{ socket: null, pid: 445119, tty: '/dev/pts/2', session: 'claude-bedrock-r-519c4d44' }]);
  assert.deepEqual(clientsOfPane({ clients }, panes[1]), [], 'clients on another socket do not count');
  assert.deepEqual(clientsOfPane({ clients: [{ ...clients[0], socket: 'agent-claude-bedrock' }] }, panes[1]).length, 1);
});

test('inventory with injected deps: one list-panes + one list-clients per socket, dead sockets skipped, tty deduped', async () => {
  const calls: string[][] = [];
  const inventory = await tmuxInventory({
    sockets: () => ['agent-a', 'agent-dead', null],
    now: () => 42,
    run: async (args) => {
      calls.push(args);
      const socket = args[0] === '-L' ? args[1] : 'default';
      if (socket === 'agent-dead') throw new Error('no server running on /tmp/tmux-1000/agent-dead');
      if (args.includes('list-panes')) return 'a-1:@0.%0\t/dev/pts/5\t100\ta-1\t%0\n';
      if (args.includes('list-clients')) return socket === 'agent-a' ? '77\t/dev/pts/9\ta-1\n' : '';
      return '';
    },
  });
  assert.equal(inventory.at, 42);
  assert.equal(calls.filter((c) => c.includes('list-panes')).length, 3);
  assert.equal(calls.filter((c) => c.includes('list-clients')).length, 2, 'no list-clients for a dead server');
  assert.equal(inventory.panes.length, 1, 'the default socket aliasing agent-a is not a second pane');
  assert.equal(inventory.panes[0].socket, 'agent-a');
  assert.deepEqual(inventory.clients, [{ socket: 'agent-a', pid: 77, tty: '/dev/pts/9', session: 'a-1' }]);
  assert.deepEqual(tmuxArgs(null, ['list-panes']), ['list-panes']);
  assert.deepEqual(tmuxArgs('agent-a', ['list-panes']), ['-L', 'agent-a', 'list-panes']);
});

test('process ancestry and wrapper-from-socket helpers', () => {
  assert.equal(parentPidFromStat('321 (claude worker (x)) S 300 321 321 0 -1'), 300);
  assert.equal(parentPidFromStat('garbage'), null);
  const ppid = new Map([[3, 2], [2, 1]]);
  const read = (pid: number) => ppid.get(pid) ?? null;
  assert.equal(paneOwnsProcess(1, 3, read), true);
  assert.equal(paneOwnsProcess(3, 3, read), true);
  assert.equal(paneOwnsProcess(9, 3, read), false);
  assert.equal(paneOwnsProcess(1, 3, read, 1), false, 'depth cap');
  assert.equal(wrapperFromSocket('agent-claude-bedrock'), 'claude-bedrock');
  assert.equal(wrapperFromSocket('agent-Bad Name'), null);
  assert.equal(wrapperFromSocket(null), null);
  assert.equal(wrapperFromSocket('default'), null);
  const panes = parsePaneTable('agent-a', 'a-1:@0.%0\t/dev/pts/5\t100\ta-1\t%0\n');
  assert.equal(matchTmuxPane(panes, { tmux: 'renamed:@0.%0', tty: '/dev/pts/5', pid: 101 })?.target, 'a-1:@0.%0');
  assert.equal(matchTmuxPane(panes, { tmux: 'a-1:@0.%0', tty: '/dev/pts/6', pid: 101 }), null, 'same target, other pty: not ours');
});
