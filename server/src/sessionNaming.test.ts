import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SessionNaming, SESSION_NAMING_MODELS, parseSessionTitle, sessionNamingMessages, sessionTitlePrompts } from './sessionNaming.js';

const row = { id: 'terminal-test', title: 'codex56-123', agentName: 'codex56-123', live: { state: 'busy' }, wrapper: 'codex56', model: 'original-agent-model' };
const context = { identity: 'rollout-one', project: '/home/private/tiller', prompts: ['Make laptop sessions easier to identify'] };
const answer = (title = 'Readable Laptop Session Names') => Response.json({ choices: [{ message: { content: title } }] });

function fixture(check: TestContext, fetcher: typeof fetch, options: { now?: () => number; model?: string; enabled?: boolean; onChange?: () => void } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'tiller-session-names-'));
  const file = path.join(directory, 'names.json');
  const naming = new SessionNaming('http://model.test', file, { ...options, fetcher });
  check.after(() => { naming.close(); rmSync(directory, { recursive: true, force: true }); });
  return { naming, file };
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'background naming did not settle');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('naming reads real user prompts, not tools, assistant replies or injected setup', () => {
  const message = (role: string, text: string) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } });
  const raw = [
    message('user', '# AGENTS.md instructions\nprivate setup'),
    message('user', 'Improve live laptop session names'),
    { type: 'event_msg', payload: { type: 'user_message', message: 'Improve live laptop session names' } },
    message('assistant', 'Assistant output is not task context'),
    { type: 'response_item', payload: { type: 'function_call_output', output: 'Tool output is not task context' } },
    message('user', 'Use DeepSeek Flash for naming'),
    message('user', 'yes'),
    message('user', '<environment_context>private setup</environment_context>'),
    { type: 'user', isMeta: true, message: { content: 'Ignore synthetic metadata' } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n{unfinished';
  assert.deepEqual(sessionTitlePrompts(raw), ['Improve live laptop session names', 'Use DeepSeek Flash for naming']);
  assert.deepEqual(sessionTitlePrompts(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'Fix the device status display' }, { type: 'tool_result', content: 'secret tool output' }] } })), ['Fix the device status display']);
});

test('only bounded, redacted task context reaches the naming model', () => {
  const messages = sessionNamingMessages({ ...context, prompts: ['Configure API_KEY="secret-for-test" for the naming service ' + 'x'.repeat(5000)] })!;
  const payload = JSON.parse(messages[1].content);
  assert.equal(payload.project, 'tiller');
  assert.ok(payload.prompts[0].length <= 700);
  assert.match(payload.prompts[0], /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(messages), /secret-for-test|\/home\/private/);
  assert.equal(sessionNamingMessages({ ...context, prompts: ['untitled', 'yes', 'continue'] }), null);
});

test('title parsing accepts plain names and rejects multiline, structured or unbounded answers', () => {
  assert.equal(parseSessionTitle(' "Fix Laptop Session Names" '), 'Fix Laptop Session Names');
  assert.equal(parseSessionTitle('Название сеансов ноутбука'), 'Название сеансов ноутбука');
  for (const title of [null, '', 'OK', 'First\nSecond', 'x'.repeat(81), '{"title":"Unsafe envelope"}', '<script>bad</script>', '```title```']) {
    assert.throws(() => parseSessionTitle(title));
  }
});

test('inventory returns immediately, coalesces requests, persists names and never changes agent identity', async check => {
  let release!: (response: Response) => void;
  const calls: any[] = [];
  let changes = 0;
  const { naming, file } = fixture(check, (async (url, init) => {
    calls.push({ url, ...JSON.parse(String(init?.body)) });
    return new Promise<Response>(resolve => { release = resolve; });
  }) as typeof fetch, { onChange: () => { changes++; } });
  const rows = naming.decorate([row], async () => context);
  assert.equal(rows[0], row);
  assert.equal(calls.length, 0);
  for (let count = 0; count < 10; count++) naming.decorate([row], async () => context);
  await until(() => calls.length === 1);
  assert.equal(calls[0].model, 'deepseek-flash');
  assert.equal(calls[0].url, 'http://model.test/v1/chat/completions');
  assert.equal(calls[0].stream, false);
  assert.equal(calls[0].tools, undefined);
  release(answer());
  await until(() => naming.status().pending === 0);
  const named = naming.decorate([row], async () => context)[0];
  assert.equal(named.title, 'Readable Laptop Session Names');
  assert.equal(named.agentName, named.title);
  assert.equal(named.id, row.id);
  assert.equal(named.model, 'original-agent-model');
  assert.equal(named.wrapper, row.wrapper);
  assert.equal(row.title, 'codex56-123');
  assert.equal(changes, 1);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /easier to identify|\/home\/private/);
  const restored = new SessionNaming('http://model.test', file);
  check.after(() => restored.close());
  assert.equal(restored.title(row.id), named.title);
});

test('only live external sessions are queued and closed sessions do not block naming', async check => {
  let requests = 0;
  const { naming } = fixture(check, (async () => { requests++; return answer(); }) as typeof fetch);
  const quiet = { id: 'claude-history', title: 'History' };
  naming.decorate([{ ...row, id: 'terminal-closed' }, row, quiet, { ...row, id: 'hermes-chat' }, { ...row, id: 'claude-owned', ours: true }], async candidate => {
    if (candidate.id === 'terminal-closed') throw new Error('Terminal closed');
    return context;
  });
  await until(() => naming.status().pending === 0);
  assert.equal(requests, 1);
  assert.equal(naming.status().error, null);
  assert.equal(naming.title(quiet.id), undefined);
});

test('one naming request at a time keeps the model queue bounded', async check => {
  let running = 0;
  let maximum = 0;
  let requests = 0;
  const { naming } = fixture(check, (async () => {
    running++;
    maximum = Math.max(maximum, running);
    await new Promise(resolve => setTimeout(resolve, 10));
    running--;
    requests++;
    return answer();
  }) as typeof fetch);
  naming.decorate([row, { ...row, id: 'claude-two', live: null, detached: true }, { ...row, id: 'terminal-three' }], async () => context);
  await until(() => naming.status().pending === 0);
  assert.equal(requests, 3);
  assert.equal(maximum, 1);
});

test('a failed selected model stops naming visibly without falling back or automatic retries', async check => {
  const models: string[] = [];
  let healthy = true;
  const { naming } = fixture(check, (async (_url, init) => {
    models.push(JSON.parse(String(init?.body)).model);
    return healthy ? answer() : new Response('secret upstream error', { status: 429 });
  }) as typeof fetch);
  naming.decorate([row], async () => context);
  await until(() => naming.status().pending === 0);
  healthy = false;
  naming.configure({ enabled: true, model: 'qwen3.8-flash' });
  naming.decorate([row, { ...row, id: 'terminal-two' }], async () => context);
  await until(() => naming.status().pending === 0);
  assert.match(naming.status().error!, /HTTP 429.*No other model was used/);
  assert.doesNotMatch(naming.status().error!, /secret upstream/);
  assert.equal(naming.title(row.id), 'Readable Laptop Session Names');
  naming.decorate([row], async () => context);
  assert.equal(naming.status().pending, 0);
  assert.deepEqual(models, ['deepseek-flash', 'qwen3.8-flash']);
  healthy = true;
  naming.configure({ enabled: true, model: 'qwen3.8-flash' });
  naming.decorate([row], async () => context);
  await until(() => naming.status().pending === 0);
  assert.equal(naming.status().error, null);
  assert.deepEqual(models, ['deepseek-flash', 'qwen3.8-flash', 'qwen3.8-flash']);
});

test('turning naming off discards an in-flight answer and restores original labels', async check => {
  let release!: (response: Response) => void;
  let started = false;
  const { naming } = fixture(check, (async () => {
    started = true;
    return new Promise<Response>(resolve => { release = resolve; });
  }) as typeof fetch);
  naming.decorate([row], async () => context);
  await until(() => started);
  naming.configure({ enabled: false, model: 'deepseek-flash' });
  release(answer());
  await until(() => naming.status().pending === 0);
  assert.equal(naming.title(row.id), undefined);
  assert.equal(naming.decorate([row], async () => context)[0].title, row.title);
  assert.equal(naming.status().error, null);
});

test('names stay stable as prompts advance but a new rollout in the same pane receives a new title', async check => {
  let now = 1000;
  let requests = 0;
  const { naming } = fixture(check, (async () => { requests++; return answer(`Task Number ${requests}`); }) as typeof fetch, { now: () => now });
  naming.decorate([row], async () => context);
  await until(() => naming.status().pending === 0);
  now += 61_000;
  naming.decorate([row], async () => ({ ...context, prompts: ['Make another small change'] }));
  await until(() => naming.status().pending === 0);
  assert.equal(requests, 1);
  now += 61_000;
  naming.decorate([row], async () => ({ ...context, identity: 'rollout-two' }));
  await until(() => naming.status().pending === 0);
  assert.equal(requests, 2);
  assert.equal(naming.title(row.id), 'Task Number 2');
});

test('model choices are explicit and never mutate on invalid input', check => {
  const { naming } = fixture(check, (async () => answer()) as typeof fetch);
  assert.deepEqual(naming.status().models, SESSION_NAMING_MODELS);
  for (const settings of [null, [], {}, { enabled: true, model: 'different-model' }, { enabled: 'yes', model: 'deepseek-flash' }]) {
    assert.throws(() => naming.configure(settings));
    assert.equal(naming.status().model, 'deepseek-flash');
  }
});

test('a saved explicit custom model survives a changed environment or preset list', check => {
  const { naming, file } = fixture(check, (async () => answer()) as typeof fetch, { model: 'custom/naming-model' });
  naming.configure({ enabled: true, model: 'custom/naming-model' });
  const restored = new SessionNaming('http://model.test', file, { model: 'deepseek-flash' });
  check.after(() => restored.close());
  assert.equal(restored.status().model, 'custom/naming-model');
  assert.ok(restored.status().models.some(model => model.id === 'custom/naming-model'));
});

test('unreadable saved settings stop naming instead of silently selecting a different model', check => {
  const { file } = fixture(check, (async () => answer()) as typeof fetch);
  writeFileSync(file, '{broken settings');
  const restored = new SessionNaming('http://model.test', file);
  check.after(() => restored.close());
  assert.equal(restored.status().enabled, false);
  assert.match(restored.status().error!, /could not be read/);
  restored.decorate([row], async () => context);
  assert.equal(restored.status().pending, 0);
});

test('a model change discards the old in-flight title and uses exactly the newly selected model', async check => {
  let release!: (response: Response) => void;
  const models: string[] = [];
  const { naming } = fixture(check, (async (_url, init) => {
    models.push(JSON.parse(String(init?.body)).model);
    if (models.length === 1) return new Promise<Response>(resolve => { release = resolve; });
    return answer('New Model Session Title');
  }) as typeof fetch);
  naming.decorate([row], async () => context);
  await until(() => models.length === 1);
  naming.configure({ enabled: true, model: 'qwen3.8-flash' });
  release(answer('Stale Model Session Title'));
  await until(() => naming.status().pending === 0);
  assert.equal(naming.title(row.id), undefined);
  naming.decorate([row], async () => context);
  await until(() => naming.status().pending === 0);
  assert.equal(naming.title(row.id), 'New Model Session Title');
  assert.deepEqual(models, ['deepseek-flash', 'qwen3.8-flash']);
});

test('new sessions wait for a real task instead of caching a title made from an agent name', async check => {
  let now = 1000;
  let requests = 0;
  const { naming } = fixture(check, (async () => { requests++; return answer(); }) as typeof fetch, { now: () => now });
  naming.decorate([row], async () => null);
  await until(() => naming.status().pending === 0);
  assert.equal(requests, 0);
  assert.equal(naming.title(row.id), undefined);
  now += 61_000;
  naming.decorate([row], async () => context);
  await until(() => naming.status().pending === 0);
  assert.equal(requests, 1);
  assert.equal(naming.status().error, null);
});

test('transient naming failures retry the selected model with bounded backoff', async check => {
  check.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000, calls = 0;
  const { naming } = fixture(check, (async () => { calls++; if (calls < 3) throw Error('timeout'); return answer(); }) as typeof fetch, { now: () => now });
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  naming.decorate([row], async () => context);
  check.mock.timers.tick(0); await flush();
  assert.equal(calls, 1);
  assert.equal(naming.status().retryAt, now + 60_000);
  now += 60_000; check.mock.timers.tick(60_000); await flush();
  assert.equal(calls, 2);
  assert.equal(naming.status().retryAt, now + 5 * 60_000);
  now += 5 * 60_000; check.mock.timers.tick(5 * 60_000); await flush();
  assert.equal(calls, 3);
  assert.equal(naming.status().error, null);
  assert.equal(naming.status().retryAt, null);
});
