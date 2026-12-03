import test from 'node:test';
import assert from 'node:assert/strict';
import { builtins, hermesSkillPrompt, paletteQuery, paletteRows, parseSkills, slashIntent, slashToken } from './slash.js';

const skills = [
  { name: 'palgate', description: 'Open the house gates', category: 'home' },
  { name: 'codex', description: 'Delegate coding to Codex', category: 'coding' },
  { name: 'review', description: 'Delegate a code review', category: 'coding' },
];

test('the skill list reads the new and the old helm shapes', () => {
  assert.deepEqual(parseSkills({ skills: [{ name: 'palgate', description: ' Open\n gates ' }] }),
    { skills: [{ name: 'palgate', description: 'Open gates', category: 'skill' }], error: null });
  assert.deepEqual(parseSkills([{ name: 'codex', description: 'x', category: 'coding' }]).skills.map(s => s.name), ['codex']);
  assert.equal(parseSkills({ skills: [], error: 'gateway down' }).error, 'gateway down');
  assert.equal(parseSkills({ nope: 1 }).skills.length, 0);
  assert.ok(parseSkills({ nope: 1 }).error);
  // Unusable and duplicate names are dropped.
  assert.deepEqual(parseSkills({ skills: [{ name: '' }, { name: 'a b' }, { name: 'X' }, { name: 'x' }, null] }).skills.map(s => s.name), ['X']);
});

test('a leading slash opens the palette; a path never does', () => {
  assert.equal(paletteQuery('/'), '');
  assert.equal(paletteQuery('/Pal'), 'pal');
  assert.equal(paletteQuery('/palgate open'), null);
  assert.equal(paletteQuery('/home/example/x.log what broke?'), null);
  assert.equal(paletteQuery('hello /img'), null);
  assert.deepEqual(slashToken('/img a red fox'), { token: 'img', rest: 'a red fox' });
  assert.equal(slashToken('/etc/hosts'), null);
});

test('palette ranks name prefix, then name, category and prose', () => {
  const rows = paletteRows('gate', [], skills);
  assert.deepEqual(rows.map(r => r.name), ['palgate', 'codex', 'review']);
  const all = paletteRows('', builtins({ generation: true, coding: false }), skills);
  assert.equal(all[0].name, 'img');
  assert.ok(!all.some(r => r.name === 'mode'), 'coding sheets need the coding capability');
  assert.ok(paletteRows('', builtins({ generation: false, coding: true }), []).some(r => r.name === 'cwd'));
  // Aliases match too.
  assert.deepEqual(paletteRows('say', builtins({ generation: true, coding: true }), []).map(r => r.name), ['tts']);
});

test('sending a slash command resolves to an action, a skill or an explicit unknown', () => {
  const commands = builtins({ generation: true, coding: true });
  assert.deepEqual(slashIntent('/img a red fox', commands, skills), { kind: 'generate', media: 'image', prompt: 'a red fox' });
  assert.deepEqual(slashIntent('/say hello', commands, skills), { kind: 'generate', media: 'speech', prompt: 'hello' });
  assert.deepEqual(slashIntent('/model', commands, skills), { kind: 'open', name: 'model' });
  assert.deepEqual(slashIntent('/PalGate open main', commands, skills), { kind: 'skill', skill: skills[0], args: 'open main' });
  assert.deepEqual(slashIntent('/deploy now', commands, skills), { kind: 'unknown', token: 'deploy' });
  assert.deepEqual(slashIntent('/img', commands, skills), { kind: 'unknown', token: 'img' });
  assert.deepEqual(slashIntent('/home/example/a.txt', commands, skills), { kind: 'none' });
  assert.deepEqual(slashIntent('plain text', commands, skills), { kind: 'none' });
  // Without generation, /img is not a command on this helm.
  assert.equal(slashIntent('/img fox', builtins({ generation: false, coding: false }), []).kind, 'unknown');
});

test('skills reach Hermes as plain language', () => {
  assert.equal(hermesSkillPrompt('palgate', ''), 'use the palgate skill');
  assert.equal(hermesSkillPrompt('palgate', ' open main '), 'use palgate: open main');
});
