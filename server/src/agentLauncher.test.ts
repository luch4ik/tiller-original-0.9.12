import assert from 'node:assert/strict';
import test from 'node:test';
import { agentLaunch } from './agentLauncher.js';

test('session launch selects unified ai only when it supports profile execution', () => {
  assert.deepEqual(agentLaunch('codex', ['app-server'], {}, () => true),
    { command: 'ai', args: ['run', 'codex', '--', 'app-server'] });
  assert.deepEqual(agentLaunch('codex', ['app-server'], {}, () => false),
    { command: 'codex', args: ['app-server'] });
});

test('explicit wrappers and profiles are never silently substituted', () => {
  assert.deepEqual(agentLaunch('claude', ['--model', 'exact'], { TILLER_CLAUDE_BIN: '/chosen/wrapper' }, () => true),
    { command: '/chosen/wrapper', args: ['--model', 'exact'] });
  assert.deepEqual(agentLaunch('claude', ['--model', 'exact'], { TILLER_CLAUDE_PROFILE: 'claude-chosen' }, () => false),
    { command: 'ai', args: ['run', 'claude-chosen', '--', '--model', 'exact'] });
});

test('a unified CLI that cannot run the profile over pipes is not selected', () => {
  const asked: string[] = [];
  const probe = (command: string, profile: string) => { asked.push(`${command} run ${profile}`); return profile === 'claude'; };
  assert.deepEqual(agentLaunch('codex', ['app-server'], {}, probe), { command: 'codex', args: ['app-server'] });
  assert.deepEqual(agentLaunch('claude', ['-p'], {}, probe), { command: 'ai', args: ['run', 'claude', '--', '-p'] });
  assert.deepEqual(asked, ['ai run codex', 'ai run claude']);
});
