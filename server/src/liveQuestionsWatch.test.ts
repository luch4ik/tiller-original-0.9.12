import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pollWatchNow, stopWatch, trackAsks, watchSession } from './sessions.js';
import { liveQuestions, type LiveAsk } from './liveQuestions.js';

const COLOR = { question: 'Which color do you prefer?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'A warm color' }, { label: 'Blue', description: 'A cool color' }] };
const SIZE = { question: 'Which size?', header: 'Size', multiSelect: true, options: [{ label: 'S', description: 'small' }, { label: 'L', description: 'large' }] };
const asked = (id: string, questions: unknown[] = [COLOR]) => ({ type: 'assistant', uuid: `ask-${id}`, message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions } }] } });
const answered = (id: string, content = 'Your questions have been answered: "Which color do you prefer?"="Red".', isError = false) =>
  ({ type: 'user', uuid: `result-${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } });
const prompt = (text: string, uuid = `prompt-${text}`) => ({ type: 'user', uuid, message: { content: text } });

function fixture(name: string, rows: unknown[] = []) {
  const dir = mkdtempSync(join(tmpdir(), `tiller-live-ask-${name}-`));
  const file = join(dir, 'fixture.jsonl');
  writeFileSync(file, rows.map((row) => JSON.stringify(row) + '\n').join(''));
  const threadId = `claude-live-ask-${name}`;
  const events: Array<{ method: string; params: any }> = [];
  let live = true;
  const arm = () => watchSession({ threadId, sessionId: 'fixture', bin: 'claude',
    emit: (method, params: any) => { if (/^tiller\/(clarify|input|claudeLive)/.test(method)) events.push({ method, params }); },
    deps: { locate: () => file, isLive: async () => live } });
  const of = (method: string) => events.filter((event) => event.method === method).map((event) => event.params);
  return {
    file, threadId, events, arm, of,
    append: (...more: unknown[]) => appendFileSync(file, more.map((row) => JSON.stringify(row) + '\n').join('')),
    end: () => { live = false; },
    cleanup: () => { stopWatch(threadId, { forget: true }); liveQuestions.drop(threadId); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('a live session’s question reaches the dock as it is asked and leaves once it is answered', async () => {
  const t = fixture('asked', [prompt('hello')]);
  try {
    t.arm();
    await pollWatchNow(t.threadId);
    assert.deepEqual(t.of('tiller/clarifyRequested'), []);
    t.append(asked('toolu_one', [COLOR, SIZE]));
    await pollWatchNow(t.threadId);
    const cards = t.of('tiller/clarifyRequested');
    assert.deepEqual(cards.map((card) => [card.threadId, card.question, card.choices, card.multiSelect, card.header]), [
      [t.threadId, 'Which color do you prefer?', ['Red', 'Blue'], false, 'Color'],
      [t.threadId, 'Which size?', ['S', 'L'], true, 'Size'],
    ]);
    assert.deepEqual(cards[0].options, [{ label: 'Red', description: 'A warm color' }, { label: 'Blue', description: 'A cool color' }]);
    assert.deepEqual(liveQuestions.list().filter((row) => row.threadId === t.threadId).map((row) => row.id), cards.map((card) => card.id));
    assert.ok(liveQuestions.pendingFor(t.threadId));
    assert.deepEqual(t.of('tiller/inputRequested'), [], 'a question the dock shows needs no second notice');

    t.append(answered('toolu_one'));
    await pollWatchNow(t.threadId);
    assert.deepEqual(t.of('tiller/clarifyResolved').map((event) => event.id), cards.map((card) => card.id));
    assert.equal(liveQuestions.pendingFor(t.threadId), false);
  } finally { t.cleanup(); }
});

test('a session already parked on a question when the watch arms is found in its transcript tail', async () => {
  const t = fixture('parked', [prompt('pick for me'), asked('toolu_parked')]);
  try {
    t.arm();
    await pollWatchNow(t.threadId);
    const [card] = t.of('tiller/clarifyRequested');
    assert.equal(card?.question, 'Which color do you prefer?');

    // A re-armed watch continues from its hand-off and does not announce the card again.
    stopWatch(t.threadId);
    t.arm();
    await pollWatchNow(t.threadId);
    assert.equal(t.of('tiller/clarifyRequested').length, 1);

    // The terminal let go: nothing waits there any more.
    t.end();
    await pollWatchNow(t.threadId);
    assert.deepEqual(t.of('tiller/clarifyResolved').map((event) => event.id), [card.id]);
    assert.equal(t.of('tiller/claudeLive').at(-1)?.live, false);
  } finally { t.cleanup(); }
});

test('a call the CLI refuses at once, or one a later prompt left behind, is never announced', async () => {
  const t = fixture('stale', [asked('toolu_dangling'), prompt('never mind that, carry on')]);
  try {
    t.arm();
    await pollWatchNow(t.threadId);
    t.append(asked('toolu_invalid'), answered('toolu_invalid', '<tool_use_error>InputValidationError: AskUserQuestion failed</tool_use_error>', true));
    await pollWatchNow(t.threadId);
    assert.deepEqual(t.of('tiller/clarifyRequested'), []);
    // An input the dock cannot render still tells the phone a human is needed.
    t.append({ type: 'assistant', uuid: 'ask-empty', message: { content: [{ type: 'tool_use', id: 'toolu_empty', name: 'AskUserQuestion', input: {} }] } });
    await pollWatchNow(t.threadId);
    assert.deepEqual(t.of('tiller/inputRequested').map((event) => event.id), ['toolu_empty']);
  } finally { t.cleanup(); }
});

test('open calls follow tool_use/tool_result pairs; sidechains and injected rows do not count', () => {
  const asks = new Map<string, LiveAsk>();
  trackAsks(asks, [
    asked('toolu_a'),
    { ...asked('toolu_side'), isSidechain: true },
    { type: 'user', uuid: 'reminder', message: { content: '<system-reminder>ping</system-reminder>' } },
    { type: 'user', uuid: 'meta', isMeta: true, message: { content: 'Caveat: hidden' } },
    { type: 'user', uuid: 'interrupt', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
  ]);
  assert.deepEqual([...asks.keys()], ['toolu_a']);
  trackAsks(asks, [asked('toolu_b'), answered('toolu_a')]);
  assert.deepEqual([...asks.keys()], ['toolu_b']);
  trackAsks(asks, [prompt('a real new prompt')]);
  assert.deepEqual([...asks.keys()], []);
});
