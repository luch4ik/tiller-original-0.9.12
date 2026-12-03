import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from './httpError.js';
import {
  LiveQuestionDock,
  NOT_SHOWN,
  driveCodexAsync,
  driveCodexSync,
  parseCodexAsyncScreen,
  parseCodexSyncScreen,
  type DriveTiming,
  type LiveAsk,
  type LiveQuestion,
  type LiveTarget,
  type PaneIO,
} from './liveQuestions.js';
import { RolloutParser } from './terminalSessions.js';

// ------------------------------------------------- screens captured on 0.163.0

const INDICATOR = ['  • Cola', '  • Water', '', '• Working (3s • esc to interrupt)', '', '• Queued follow-up inputs', '  ? 2 questions', '    shift+← to answer', '', '',
  '› Ask Codex to do anything', '', '  GPT-6.1-Sol default · /tmp/tiller-ask-mock/codex-work', '  ← for agents · ? for shortcuts'].join('\n');
const PANEL = ['• Working (4s • esc to interrupt)', '', '• Queued follow-up inputs', '', '', '  1 of 2', '  Which size?', '', '  › 1. Small', '    2. Large', '    3. Other', '',
  '  enter submit   ^] skip   shift+→ main prompt   shift+← next question'].join('\n');
const TYPED = ['• Working (6s • esc to interrupt)', '', '• Queued follow-up inputs', '', '', '  2 of 2', '  Which drink?', '', '    1. Cola', '    2. Water', '  › 3. my own', '',
  '  enter submit   ^] skip   shift+→ prev question'].join('\n');
const AFTER_FIRST = ['  • Water', '', '• Working (7s • esc to interrupt)', '', '• Messages to be submitted after next tool call (press esc to interrupt and send immediately)',
  '  ↳ > Which drink?', '', '    my own', '', '• Queued follow-up inputs', '', '', '  Which size?', '', '  › 1. Small', '    2. Large', '    3. Other', '',
  '  enter submit   ^] skip   shift+→ main prompt'].join('\n');
const SYNC = ['', '  Question 1/3 (3 unanswered)', '  Which size?', '', '  › 1. Small              s', '    2. Large              l',
  '    3. None of the above  Optionally, add details in notes (tab)', '', '  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt'].join('\n');
const SYNC_NOTES = ['', '  Question 1/3 (3 unanswered)', '  Which size?', '', '    1. Small              s', '    2. Large              l',
  '  › 3. None of the above  Optionally, add details in notes (tab)', '', '  › bigger than large', '', '  tab or esc to clear notes | enter to submit answer'].join('\n');

test('Codex question screens are read off real 0.163.0 captures', () => {
  assert.deepEqual(parseCodexAsyncScreen(INDICATOR), { kind: 'indicator', count: 2, queued: [] });
  assert.deepEqual(parseCodexAsyncScreen(PANEL), {
    kind: 'panel', text: ['Which size?'], next: true, prev: false, queued: [],
    rows: [{ n: 1, text: 'Small', focused: true }, { n: 2, text: 'Large', focused: false }, { n: 3, text: 'Other', focused: false }],
  });
  const typed = parseCodexAsyncScreen(TYPED);
  assert.ok(typed.kind === 'panel' && typed.prev && !typed.next && typed.rows[2].text === 'my own' && typed.rows[2].focused);
  const after = parseCodexAsyncScreen(AFTER_FIRST);
  assert.ok(after.kind === 'panel' && after.text[0] === 'Which size?');
  assert.deepEqual(after.queued, ['Which drink?']);
  assert.deepEqual(parseCodexAsyncScreen('› Ask Codex to do anything\n\n  GPT-6.1-Sol default'), { kind: 'none', queued: [] });

  assert.deepEqual(parseCodexSyncScreen(SYNC), {
    kind: 'question', index: 1, total: 3, question: 'Which size?', notes: { open: false, text: '' },
    rows: [{ n: 1, text: 'Small', focused: true }, { n: 2, text: 'Large', focused: false }, { n: 3, text: 'None of the above', focused: false }],
  });
  const notes = parseCodexSyncScreen(SYNC_NOTES);
  assert.ok(notes.kind === 'question' && notes.notes.open && notes.notes.text === 'bigger than large' && notes.rows[2].focused);
  assert.deepEqual(parseCodexSyncScreen(INDICATOR), { kind: 'none' });
});

// ------------------------------------------------------- the rollout parser

const row = (type: string, payload: unknown) => JSON.stringify({ type, timestamp: '2026-10-24T13:56:13.391Z', payload });
const call = (name: string, callId: string, args: unknown) => row('response_item', { type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args) });
const output = (callId: string, value: string) => row('response_item', { type: 'function_call_output', call_id: callId, output: value });
const reply = (answers: unknown[]) => row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text',
  text: `<send_user_message_question_reply>\n${JSON.stringify(answers)}\n</send_user_message_question_reply>` }] });

test('a Codex rollout keeps the questions its agent is still waiting on', () => {
  const parser = new RolloutParser();
  const events = parser.append([
    row('event_msg', { type: 'task_started', turn_id: 't1' }),
    call('request_user_input_async', 'call_two', { questions: [{ title: 'Which size?', options: ['Small', 'Large'] }, { title: 'Which drink?', options: ['Cola', 'Water'] }] }),
    output('call_two', '{"accepted":true}'),
    call('request_user_input_async', 'call_refused', { questions: [{ title: 'Never shown?' }] }),
    output('call_refused', 'unsupported call: request_user_input_async'),
    call('request_user_input', 'call_sync', { questions: [{ id: 'c', header: 'Color', question: 'Which color?', options: [{ label: 'Red', description: 'warm' }] }] }),
    call('request_user_input', 'call_bad', { nope: true }),
  ].join('\n') + '\n', 0, 'r');
  assert.deepEqual(events.filter((event) => event.method === 'tiller/inputRequested').map((event) => event.params.id), ['call_bad']);
  assert.deepEqual(parser.pendingAsks().map((ask) => [ask.id, ask.mode, ask.questions.map((q) => q.question), ask.done]), [
    ['call_two', 'async', ['Which size?', 'Which drink?'], []],
    ['call_sync', 'sync', ['Which color?'], []],
  ]);
  assert.deepEqual(parser.pendingAsks()[1].questions[0], { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm', preview: false }] });

  parser.append([
    reply([{ answer: 'my own', question: 'Which drink?', questionItemId: '["request_user_input_async","call_two",1]' }]),
    output('call_sync', '{"answers":{"c":{"answers":["Red"]}}}'),
  ].join('\n') + '\n', 1000, 'r');
  assert.deepEqual(parser.pendingAsks().map((ask) => [ask.id, ask.done]), [['call_two', [1]]]);
  parser.append(reply([{ answer: 'Small', question: 'Which size?', questionItemId: '["request_user_input_async","call_two",0]' }]) + '\n', 2000, 'r');
  assert.deepEqual(parser.pendingAsks(), []);

  parser.append(call('request_user_input_async', 'call_late', { questions: [{ title: 'Still there?' }] }) + '\n' + output('call_late', '{"accepted":true}') + '\n', 3000, 'r');
  assert.equal(parser.pendingAsks().length, 1);
  parser.append(row('event_msg', { type: 'task_complete', turn_id: 't1' }) + '\n', 4000, 'r');
  assert.deepEqual(parser.pendingAsks(), [], 'the turn ended: its async questions left the screen');
});

// ------------------------------------------------ Codex TUIs, as measured

const q = (question: string, labels: string[] = []): LiveQuestion => ({ question, header: null, multiSelect: false, options: labels.map((label) => ({ label, description: null, preview: false })) });

/** request_user_input_async on 0.163.0: indicator, shift+← panel, Enter queues one answer at a time. */
class FakeCodexAsync implements PaneIO {
  keys: string[] = [];
  open = false;
  at = 0;
  pending: number[];
  focus: number[];
  typed: string[];
  queued: Array<{ question: string; answer: string }> = [];
  copyMode = false;
  constructor(readonly questions: LiveQuestion[]) {
    this.pending = questions.map((_, i) => i);
    this.focus = questions.map(() => 0);
    this.typed = questions.map(() => '');
  }
  async inCopyMode() { return this.copyMode; }
  async capture() { return this.render(); }
  async paste(text: string) {
    this.keys.push(`paste:${text}`);
    if (!this.open) return;
    const i = this.pending[this.at];
    if (!this.questions[i].options.length || this.focus[i] === this.questions[i].options.length) this.typed[i] += text;
  }
  async key(key: string) {
    this.keys.push(key);
    if (key === 'Escape' || /^\d$/.test(key)) throw new Error(`the driver must never send ${key}`);
    const i = this.pending[this.at];
    if (key === 'S-Left') { if (!this.open) { if (this.pending.length) { this.open = true; this.at = 0; } } else if (this.at < this.pending.length - 1) this.at++; return; }
    if (!this.open) return;
    if (key === 'S-Right') { if (this.at === 0) this.open = false; else this.at--; return; }
    const rows = this.questions[i].options.length ? this.questions[i].options.length + 1 : 0;
    if (key === 'Down') this.focus[i] = Math.min(rows - 1, this.focus[i] + 1);
    if (key === 'Up') this.focus[i] = Math.max(0, this.focus[i] - 1);
    if (key === 'Enter') {
      const options = this.questions[i].options;
      const answer = options.length && this.focus[i] < options.length ? options[this.focus[i]].label : this.typed[i];
      if (!answer) return;
      this.queued.push({ question: this.questions[i].question, answer });
      this.pending.splice(this.at, 1);
      if (!this.pending.length) this.open = false;
      this.at = Math.min(this.at, this.pending.length - 1);
    }
  }
  render(): string {
    const lines = ['• Working (4s • esc to interrupt)', ''];
    if (this.queued.length) {
      lines.push('• Messages to be submitted after next tool call (press esc to interrupt and send immediately)');
      for (const item of this.queued) lines.push(`  ↳ > ${item.question}`, '', `    ${item.answer.split('\n')[0]}`);
      lines.push('');
    }
    if (this.pending.length) {
      lines.push('• Queued follow-up inputs');
      if (!this.open) lines.push(`  ? ${this.pending.length} question${this.pending.length > 1 ? 's' : ''}`, '    shift+← to answer');
      else {
        const i = this.pending[this.at];
        const question = this.questions[i];
        lines.push('', '', ...(this.pending.length > 1 ? [`  ${this.at + 1} of ${this.pending.length}`] : []), `  ${question.question}`, '');
        if (question.options.length) {
          [...question.options.map((o) => o.label), this.typed[i] || 'Other'].forEach((label, r) => lines.push(`  ${this.focus[i] === r ? '›' : ' '} ${r + 1}. ${label}`));
        } else lines.push(...(this.typed[i] || 'Type your answer').split('\n').map((line) => `  ${line}`));
        lines.push('', `  enter submit   ^] skip   ${this.at === 0 ? 'shift+→ main prompt' : 'shift+→ prev question'}${this.at < this.pending.length - 1 ? '   shift+← next question' : ''}`);
      }
      lines.push('');
    }
    if (!this.open) lines.push('› Ask Codex to do anything', '', '  GPT-6.1-Sol default · /tmp/work');
    return lines.join('\n');
  }
}

/** request_user_input on 0.163.0: one dialog, notes on Tab, Enter submits and moves on, the last submits all. */
class FakeCodexSync implements PaneIO {
  keys: string[] = [];
  at = 0;
  focus: number[];
  notes: Array<{ open: boolean; text: string }>;
  answered = new Map<number, string[]>();
  submitted: Record<string, string[]> | null = null;
  constructor(readonly questions: LiveQuestion[]) {
    this.focus = questions.map(() => 0);
    this.notes = questions.map(() => ({ open: false, text: '' }));
  }
  async capture() { return this.render(); }
  async paste(text: string) { this.keys.push(`paste:${text}`); if (this.notes[this.at]?.open) this.notes[this.at].text += text; }
  async key(key: string) {
    this.keys.push(key);
    if (key === 'Escape' || /^\d$/.test(key)) throw new Error(`the driver must never send ${key}`);
    if (this.submitted) return;
    const rows = this.questions[this.at].options.length + 1;
    const notes = this.notes[this.at];
    if (key === 'Down' || key === 'Up') {
      this.focus[this.at] = Math.max(0, Math.min(rows - 1, this.focus[this.at] + (key === 'Down' ? 1 : -1)));
      this.answered.delete(this.at); // a new pick un-answers the question
    } else if (key === 'Tab') {
      if (notes.open) { notes.open = false; notes.text = ''; } else notes.open = true;
    } else if ((key === 'Right' || key === 'Left') && !notes.open) {
      this.at = (this.at + (key === 'Right' ? 1 : this.questions.length - 1)) % this.questions.length;
    } else if (key === 'Enter') {
      const none = this.focus[this.at] === rows - 1;
      if (none && !notes.text) { notes.open = true; return; }
      const label = none ? 'None of the above' : this.questions[this.at].options[this.focus[this.at]].label;
      this.answered.set(this.at, notes.text ? [label, `user_note: ${notes.text}`] : [label]);
      if (this.answered.size === this.questions.length) {
        this.submitted = Object.fromEntries(this.questions.map((question, i) => [question.question, this.answered.get(i)!]));
        return;
      }
      for (let step = 1; step <= this.questions.length; step++) {
        const next = (this.at + step) % this.questions.length;
        if (!this.answered.has(next)) { this.at = next; break; }
      }
    }
  }
  render(): string {
    if (this.submitted) return '• Questions answered\n\n› Ask Codex to do anything';
    const question = this.questions[this.at];
    const labels = [...question.options.map((o) => o.label), 'None of the above'];
    const notes = this.notes[this.at];
    const last = this.answered.size === this.questions.length - 1 && !this.answered.has(this.at);
    return ['', `  Question ${this.at + 1}/${this.questions.length} (${this.questions.length - this.answered.size} unanswered)`, `  ${question.question}`, '',
      ...labels.map((label, r) => `  ${this.focus[this.at] === r ? '›' : ' '} ${r + 1}. ${label.padEnd(17)}  ${r === labels.length - 1 ? 'Optionally, add details in notes (tab)' : 'desc'}`), '',
      ...(notes.open ? [`  › ${notes.text || 'Add notes'}`, ''] : []),
      notes.open ? '  tab or esc to clear notes | enter to submit answer' : `  tab to add notes | enter to submit ${last ? 'all' : 'answer'} | ←/→ to navigate questions | esc to interrupt`].join('\n');
  }
}

function fakeTiming(): DriveTiming {
  let clock = 0;
  return { pollMs: 10, stepTimeoutMs: 200, appearTimeoutMs: 300, totalTimeoutMs: 30_000, sleep: async (ms) => { clock += ms; }, now: () => clock };
}
const SIZE = q('Which size?', ['Small', 'Large']);
const DRINK = q('Which drink?', ['Cola', 'Water']);
const NAME = q('What should the release be called?');
const asyncAsk = (...questions: LiveQuestion[]): LiveAsk => ({ id: 'call_fixture', mode: 'async', questions });

test('a Codex async question is opened, answered and closed again', async () => {
  const tui = new FakeCodexAsync([SIZE, DRINK]);
  await driveCodexAsync(tui, asyncAsk(SIZE, DRINK), [undefined, 'Water'], fakeTiming());
  assert.deepEqual(tui.queued, [{ question: 'Which drink?', answer: 'Water' }]);
  assert.deepEqual(tui.keys, ['S-Left', 'S-Left', 'Down', 'Enter', 'S-Right']);
  assert.equal(tui.open, false, 'back on the main prompt');

  await driveCodexAsync(tui, asyncAsk(SIZE, DRINK), ['bigger please'], fakeTiming());
  assert.deepEqual(tui.queued.at(-1), { question: 'Which size?', answer: 'bigger please' });

  const free = new FakeCodexAsync([NAME]);
  await driveCodexAsync(free, asyncAsk(NAME), ['Release "Aurora"\nsecond line'], fakeTiming());
  assert.deepEqual(free.queued, [{ question: 'What should the release be called?', answer: 'Release "Aurora"\nsecond line' }]);
  assert.deepEqual(free.keys, ['S-Left', 'paste:Release "Aurora"\nsecond line', 'Enter']);
});

test('a Codex async question that is gone, or holds a draft, is not answered', async () => {
  const gone = new FakeCodexAsync([SIZE]);
  gone.pending = [];
  await assert.rejects(driveCodexAsync(gone, asyncAsk(SIZE), ['Small'], fakeTiming()), (error: unknown) => error instanceof HttpError && error.message === NOT_SHOWN);
  assert.deepEqual(gone.keys, []);

  const other = new FakeCodexAsync([q('Something else?', ['A', 'B'])]);
  await assert.rejects(driveCodexAsync(other, asyncAsk(SIZE), ['Small'], fakeTiming()), (error: unknown) => error instanceof HttpError && error.message === NOT_SHOWN);
  assert.equal(other.open, false, 'the panel it opened to look is closed again');

  const draft = new FakeCodexAsync([NAME]);
  draft.typed[0] = 'half a thought';
  await assert.rejects(driveCodexAsync(draft, asyncAsk(NAME), ['mine'], fakeTiming()), (error: unknown) => error instanceof HttpError && error.status === 409);
  assert.deepEqual(draft.queued, []);
});

test('a Codex request_user_input set is answered question by question and submitted on the last', async () => {
  const tui = new FakeCodexSync([SIZE, NAME.options.length ? NAME : q('What should it be called?', ['Aurora', 'Borealis']), DRINK]);
  const ask: LiveAsk = { id: 'call_sync', mode: 'sync', questions: tui.questions };
  await driveCodexSync(tui, ask, ['bigger than large', 'Aurora', 'Water'], fakeTiming());
  assert.deepEqual(tui.submitted, {
    'Which size?': ['None of the above', 'user_note: bigger than large'],
    'What should it be called?': ['Aurora'],
    'Which drink?': ['Water'],
  });
  assert.deepEqual(tui.keys, ['Down', 'Down', 'Tab', 'paste:bigger than large', 'Enter', 'Enter', 'Down', 'Enter']);

  const gone = new FakeCodexSync([SIZE]);
  gone.submitted = {};
  await assert.rejects(driveCodexSync(gone, { id: 'x', mode: 'sync', questions: [SIZE] }, ['Small'], fakeTiming()), (error: unknown) => error instanceof HttpError && error.message === NOT_SHOWN);
  assert.deepEqual(gone.keys, []);
});

test('the dock sends Codex async answers one by one and settles what the rollout reports', async () => {
  const events: Array<{ method: string; params: any }> = [];
  const driven: Array<readonly (string | undefined)[]> = [];
  const dock = new LiveQuestionDock(async (_kind, _io, _ask, answers) => { driven.push(answers); });
  const target: LiveTarget = { threadId: 'terminal-x', kind: 'codex', emit: (method, params) => events.push({ method, params }),
    drive: (operation) => operation({ capture: async () => '', key: async () => {}, paste: async () => {} }), watched: () => true };
  const ask = asyncAsk(SIZE, DRINK);
  dock.sync(target, [ask]);
  const [size, drink] = dock.list().map((row) => row.id);
  assert.equal(dock.blocks('terminal-x'), false, 'async questions sit beside the prompt');
  assert.deepEqual(await dock.answer(drink, 'Water'), { submitted: true, waiting: 1 });
  assert.deepEqual(driven, [[undefined, 'Water']]);
  assert.deepEqual(dock.list().map((row) => row.id), [size]);
  dock.sync(target, [{ ...ask, done: [1] }]);
  dock.sync(target, [{ ...ask, done: [0, 1] }]);
  assert.deepEqual(events.filter((event) => event.method === 'tiller/clarifyResolved').map((event) => event.params.id), [drink, size],
    'answered at the laptop: resolved once, never twice');
  dock.sync(target, [{ id: 'call_sync', mode: 'sync', questions: [SIZE] }]);
  assert.equal(dock.blocks('terminal-x'), true);
});
