import test from 'node:test';
import { strict as assert } from 'node:assert';
import {
  spawnPlan, spawnSessionName, spawnSocket, spawnAgentSession, SpawnError, SPAWN_LIMIT,
  isSpawnedSession, isRouteVar, tmuxLiteral, splitAgentEnv, type SpawnEngine, type TmuxRun, type TmuxOutcome,
} from './agentSpawn.js';

/** Never the real launcher: agentLaunch's probe runs `ai run claude -- --version`,
 * which Claude Code takes as a prompt — every test run left a junk session. */
const launch = (engine: SpawnEngine, args: string[]) => ({ command: engine, args });

const ok = (stdout = ''): TmuxOutcome => ({ status: 0, stdout, stderr: '' });
const noServer: TmuxOutcome = { status: 1, stdout: '', stderr: 'no server running on /tmp/tmux-1000/agent-claude' };

/** A fake tmux: answers by subcommand and records every call with its client env. */
function fakeTmux(answers: Partial<Record<string, TmuxOutcome>> = {}) {
  const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const run: TmuxRun = async (args, env) => {
    calls.push({ args, env });
    return answers[args[2]] ?? (args[2] === 'new-session' ? ok() : noServer);
  };
  return { run, calls };
}

test('spawn plan: detached session on the engine socket, launcher argv kept intact', () => {
  const plan = spawnPlan('/tmp/wt', 'codex-99', 'agent-codex', { command: 'ai', args: ['run', 'codex', '--'] });
  assert.deepEqual(
    plan.args,
    ['-L', 'agent-codex', 'new-session', '-d', '-s', 'codex-99', '-c', '/tmp/wt', '--', 'ai', 'run', 'codex', '--'],
  );
});

test('spawn plan: the directory reaches tmux literally, never as a format', () => {
  // tmux 3.7 expands `-c`: `#(cmd)` ran cmd (verified on a scratch socket).
  assert.equal(tmuxLiteral('/srv/x#(touch pwned)'), '/srv/x##(touch pwned)');
  assert.equal(tmuxLiteral('/home/example/#{pane_id}'), '/home/example/##{pane_id}');
  const plan = spawnPlan('/srv/x#(id)', 'claude-1', 'agent-claude', { command: 'claude', args: [] });
  assert.equal(plan.args[plan.args.indexOf('-c') + 1], '/srv/x##(id)');
  assert.equal(plan.cwd, '/srv/x#(id)');
});

test('spawn socket: the engine\'s own wrapper server, never another wrapper\'s', () => {
  assert.equal(spawnSocket('claude'), 'agent-claude');
  assert.equal(spawnSocket('codex'), 'agent-codex');
});

test('session name: <engine>-<digits>, parseable as a wrapper-owned tmux session', () => {
  const name = spawnSessionName('claude');
  assert.match(name, /^claude-\d+$/);
  assert.match(name, /^([a-z][a-z0-9-]*?)-(?:\d+|r-[0-9a-f]+)$/);
  assert.ok(isSpawnedSession('claude', name));
  assert.ok(!isSpawnedSession('claude', 'claude-171953'), 'a wrapper session (HHMMSS) is not ours');
  assert.ok(!isSpawnedSession('codex', name));
});

test('spawnAgentSession validates engine and cwd before touching tmux', async () => {
  const { run, calls } = fakeTmux();
  await assert.rejects(spawnAgentSession('gemini' as unknown as SpawnEngine, { launch }, run), SpawnError);
  for (const cwd of ['/definitely/not/here', 'relative/dir', import.meta.filename]) {
    await assert.rejects(spawnAgentSession('claude', { cwd, launch }, run),
      (error: unknown) => error instanceof SpawnError && error.status === 400);
  }
  assert.equal(calls.length, 0);
});

test('claude starts with its session id, so the reply names the inventory thread', async () => {
  const { run, calls } = fakeTmux();
  const result = await spawnAgentSession('claude', { cwd: '/tmp', launch, env: {} }, run);
  const created = calls.find((call) => call.args[2] === 'new-session')!;
  const argv = created.args.slice(created.args.indexOf('--') + 1);
  assert.equal(argv[0], 'claude');
  assert.equal(argv[1], '--session-id');
  assert.match(argv[2], /^[0-9a-f-]{36}$/);
  assert.equal(result.id, `claude-${argv[2]}`);
  assert.equal(result.socket, 'agent-claude');
  assert.equal(result.cwd, '/tmp');
  assert.ok(isSpawnedSession('claude', result.session));
});

test('codex has no id until its pane runs', async () => {
  const { run, calls } = fakeTmux();
  const result = await spawnAgentSession('codex', { cwd: '/tmp', launch, env: {} }, run);
  assert.equal(result.id, null);
  assert.deepEqual(calls.at(-1)!.args.slice(-2), ['--', 'codex']);
});

test('the tmux client never carries helm settings: a new server would hand them to every agent', async () => {
  const before = process.env.TILLER_FAKE_SIGNING_KEY;
  process.env.TILLER_FAKE_SIGNING_KEY = 'not-a-real-secret';
  try {
    for (const engine of ['claude', 'codex'] as const) {
      const { run, calls } = fakeTmux();
      await spawnAgentSession(engine, { cwd: '/tmp', launch }, run);
      assert.ok(calls.length > 0);
      for (const call of calls) {
        assert.deepEqual(Object.keys(call.env).filter((key) => key.startsWith('TILLER_')), [], `${engine}: ${call.args.join(' ')}`);
      }
    }
  } finally {
    if (before === undefined) delete process.env.TILLER_FAKE_SIGNING_KEY;
    else process.env.TILLER_FAKE_SIGNING_KEY = before;
  }
});

test('a running server is scrubbed of helm settings an older helm left in it', async () => {
  const { run, calls } = fakeTmux({
    'list-sessions': ok('claude-171953\n'),
    'show-environment': ok('HOME=/home/example\nTILLER_TOKEN=x\n-TILLER_GONE\nTILLER_REALTIME_KEY=y\n'),
    'set-environment': ok(),
  });
  await spawnAgentSession('claude', { cwd: '/tmp', launch, env: {} }, run);
  const unset = calls.filter((call) => call.args[2] === 'set-environment').map((call) => call.args.slice(3));
  assert.deepEqual(unset, [['-gu', 'TILLER_TOKEN'], ['-gu', 'TILLER_REALTIME_KEY']]);
  assert.equal(calls.at(-1)!.args[2], 'new-session', 'scrubbed before the session exists');
});

test('route settings travel with the session (-e), never in a new server\'s globals', async () => {
  const env = {
    HOME: '/home/example', HTTPS_PROXY: 'http://127.0.0.1:1090', TILLER_TOKEN: 'x',
    CLAUDE_CONFIG_DIR: '/home/example/.claude', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5', ANTHROPIC_SMALL_FAST_MODEL: 'claude-opus-5',
  };
  assert.ok(isRouteVar('ANTHROPIC_DEFAULT_FABLE_MODEL') && isRouteVar('CLAUDE_CODE_USE_MANTLE') && isRouteVar('AWS_BEARER_TOKEN_BEDROCK'));
  assert.ok(!isRouteVar('CLAUDE_CODE_HTTPS_PROXY') && !isRouteVar('HTTPS_PROXY') && !isRouteVar('HOME'));
  assert.deepEqual(splitAgentEnv(env), {
    client: { HOME: '/home/example', HTTPS_PROXY: 'http://127.0.0.1:1090' },
    session: { CLAUDE_CONFIG_DIR: '/home/example/.claude', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5', ANTHROPIC_SMALL_FAST_MODEL: 'claude-opus-5' },
  });
  const { run, calls } = fakeTmux();
  await spawnAgentSession('claude', { cwd: '/tmp', launch, env }, run);
  for (const call of calls) assert.deepEqual(call.env, { HOME: '/home/example', HTTPS_PROXY: 'http://127.0.0.1:1090' });
  const created = calls.at(-1)!.args;
  const options = created.slice(0, created.indexOf('--'));
  assert.deepEqual(options.filter((_, i) => options[i - 1] === '-e'), [
    'CLAUDE_CONFIG_DIR=/home/example/.claude', 'ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-5', 'ANTHROPIC_SMALL_FAST_MODEL=claude-opus-5',
  ]);
});

test('stale route globals on the owner\'s claude server are cleared unless this session sets them', async () => {
  const globals = 'ANTHROPIC_BASE_URL=http://other\nCLAUDE_CONFIG_DIR=/home/example/.config/klaude\nCLAUDE_CODE_USE_BEDROCK=1\n'
    + 'ANTHROPIC_MODEL=claude-opus-5-5\nAWS_PROFILE=bedrock\nCLAUDE_CODE_HTTPS_PROXY=http://127.0.0.1:1090\nHOME=/home/example\n';
  const claude = fakeTmux({ 'list-sessions': ok('claude-171953\n'), 'show-environment': ok(globals), 'set-environment': ok() });
  await spawnAgentSession('claude', { cwd: '/tmp', launch, env: { CLAUDE_CONFIG_DIR: '/home/example/.claude' } }, claude.run);
  assert.deepEqual(claude.calls.filter((call) => call.args[2] === 'set-environment').map((call) => call.args[4]),
    ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_MODEL', 'AWS_PROFILE']);
  // Codex reads none of them: its server keeps its globals apart from helm settings.
  const codex = fakeTmux({ 'list-sessions': ok('codex-120000\n'), 'show-environment': ok(globals + 'TILLER_TOKEN=x\n'), 'set-environment': ok() });
  await spawnAgentSession('codex', { cwd: '/tmp', launch, env: {} }, codex.run);
  assert.deepEqual(codex.calls.filter((call) => call.args[2] === 'set-environment').map((call) => call.args[4]), ['TILLER_TOKEN']);
});

test('a server that refuses the scrub gets no session', async () => {
  const { run, calls } = fakeTmux({
    'list-sessions': ok('claude-171953\n'),
    'show-environment': ok('TILLER_TOKEN=x\n'),
    'set-environment': { status: 1, stdout: '', stderr: 'denied' },
  });
  await assert.rejects(spawnAgentSession('claude', { cwd: '/tmp', launch, env: {} }, run), SpawnError);
  assert.ok(!calls.some((call) => call.args[2] === 'new-session'));
});

test('spawns are capped per engine; wrapper sessions on the socket do not count', async () => {
  const ours = Array.from({ length: SPAWN_LIMIT }, (_, i) => `codex-17958159732${String(i).padStart(2, '0')}12`);
  const full = fakeTmux({ 'list-sessions': ok([...ours, 'codex-201500'].join('\n')) });
  await assert.rejects(spawnAgentSession('codex', { cwd: '/tmp', launch, env: {} }, full.run),
    (error: unknown) => error instanceof SpawnError && error.status === 429);
  assert.ok(!full.calls.some((call) => call.args[2] === 'new-session'));
  const roomy = fakeTmux({ 'list-sessions': ok([...ours.slice(1), 'codex-201500', 'codex-201501'].join('\n')), 'show-environment': ok('') });
  await spawnAgentSession('codex', { cwd: '/tmp', launch, env: {} }, roomy.run);
  assert.equal(roomy.calls.at(-1)!.args[2], 'new-session');
});

test('spawnAgentSession surfaces tmux failure text', async () => {
  const { run } = fakeTmux({ 'new-session': { status: 1, stdout: '', stderr: 'create window failed: fork failed' } });
  await assert.rejects(spawnAgentSession('claude', { cwd: '/tmp', launch, env: {} }, run),
    (error: unknown) => error instanceof SpawnError && error.status === 500 && /fork failed/.test(error.message));
});
