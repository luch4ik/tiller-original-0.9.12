import test from 'node:test';
import assert from 'node:assert/strict';
import { commandLabel, shellWords } from './commandLabel.js';
import { engineName, engineOf } from './engine.js';

test('commands read as what they did, not "Command finished"', () => {
  const done = (command: unknown) => commandLabel(command).done;
  assert.equal(done('npm test'), 'Ran tests');
  assert.equal(done('cd /home/example/tiller && npm run build'), 'Built the project');
  assert.equal(done('npx tsc --noEmit'), 'Type-checked');
  assert.equal(done('node --import tsx --test server/src/*.test.ts'), 'Ran tests');
  assert.equal(done("/usr/bin/zsh -lc 'sed -n 1,80p web/src/styles.css'"), 'Read styles.css');
  assert.equal(done(['bash', '-lc', 'cat -n web/src/App.tsx']), 'Read App.tsx');
  assert.equal(done('git status --short'), 'Checked git status');
  assert.equal(done('git diff HEAD~1'), 'Viewed the diff');
  assert.equal(done('ls -la'), 'Listed files');
  assert.equal(done('rg -n "orb" web/src'), 'Searched src');
  assert.equal(done('pnpm install'), 'Installed packages');
  assert.equal(done('python3 -m pytest -q'), 'Ran tests');
  assert.equal(done('kubectl rollout status deploy/tiller'), 'Ran kubectl rollout');
  assert.equal(done("for f in *.ts; do wc -l $f; done"), 'Ran a shell script');
  assert.equal(done('(cd web && make)'), 'Built the project');
  assert.equal(commandLabel('npm test').doing, 'Running tests');
});

test('labels never surface flags, values, patterns or URL secrets', () => {
  assert.equal(commandLabel('curl -H "Authorization: Bearer sk-live-123" https://api.example.com/v1?token=abc').done, 'Fetched api.example.com');
  assert.equal(commandLabel('FOO_TOKEN=hunter2 npm test').done, 'Ran tests');
  // A grep pattern is an argument, not a place.
  assert.equal(commandLabel('grep -rn "password=hunter2"').done, 'Searched files');
  assert.equal(commandLabel('mysql -u root -psecret').done, 'Ran mysql');
  assert.equal(commandLabel('python3 -c "import os; print(os.environ)"').done, 'Ran a Python snippet');
  // Nothing recognisable: a neutral line, still not "Command finished".
  assert.equal(commandLabel('').done, 'Ran a command');
  assert.equal(commandLabel(undefined).done, 'Ran a command');
});

test('shell words honour quotes', () => {
  assert.deepEqual(shellWords(`rg -n "two words" 'and more' plain`), ['rg', '-n', 'two words', 'and more', 'plain']);
  assert.deepEqual(shellWords(`echo ""`), ['echo', '']);
});

test('engineOf reads the engine from a thread id in one place', () => {
  assert.equal(engineOf('hermes-abc'), 'hermes');
  assert.equal(engineOf('claude-123'), 'claude');
  assert.equal(engineOf('terminal-9'), 'terminal');
  assert.equal(engineOf('019a2b3c-0000-7000-8000-000000000000'), 'codex');
  assert.equal(engineOf(null), null);
  assert.equal(engineName(engineOf('terminal-9')), 'Codex');
  assert.equal(engineName('hermes'), 'Hermes');
});
