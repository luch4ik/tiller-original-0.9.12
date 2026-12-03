import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from './httpError.js';
import {
  LiveQuestionDock,
  NOT_SHOWN,
  driveClaudeAsk,
  liveAnswerText,
  liveClarifyId,
  parseAskUserQuestion,
  parseClaudeAskScreen,
  parseCodexQuestions,
  planAnswer,
  questionOnScreen,
  type DriveTiming,
  type LiveAsk,
  type LiveQuestion,
  type LiveTarget,
  type PaneIO,
} from './liveQuestions.js';

// ------------------------------------------------- screens captured on 2.1.282

const RULE100 = '─'.repeat(100);
const RULE160 = '─'.repeat(160);
const RULE70 = '─'.repeat(70);

/** Fullscreen TUI, 100 columns: free text typed into a multi-select question. */
const MULTI_TYPED = [
  '❯ SCENARIO multi2', '', '● Asking scenario multi2.', RULE100,
  '←  ☒ Sides  ☐ Drink  ✔ Submit  →', '', 'Pick sides?', '',
  '  1. [ ] Fries', '         f', '  2. [✔] Salad', '         s', '❯ 3. [✔] onion rings', '     Next', RULE100,
  '  4. Chat about this', '', 'Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in nano · Esc to cancel', '', '',
].join('\n');

const REVIEW = [
  '❯ SCENARIO multi2', '', '● Asking scenario multi2.', '', RULE100,
  '←  ☒ Sides  ☒ Drink  ✔ Submit  →', '', 'Review your answers', '',
  ' ● Pick sides?', '   → Salad, onion rings', ' ● Pick a drink?', '   → Water', '',
  'Ready to submit your answers?', '', '❯ 1. Submit answers', '  2. Cancel', '',
].join('\n');

const CHAT_FOCUSED = [
  '● Asking scenario multi2.', RULE100, '←  ☒ Sides  ☐ Drink  ✔ Submit  →', '', 'Pick a drink?', '',
  '  1. Cola', '     c', '  2. Water', '     w', '  3. Type something.', RULE100,
  '❯ 4. Chat about this', '', 'Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in nano · Esc to cancel',
].join('\n');

/** Default TUI, 160 columns: a lone single-select question under the transcript. */
const SINGLE = [
  '❯ SCENARIO single', '', '● Asking scenario single.', RULE160, ' ☐ Color', '', 'Which color do you prefer?', '',
  '  1. Red', '     A warm color', '  2. Green', '     A natural color', '❯ 3. Blue', '     A cool color', '  4. Type something.', RULE160,
  '  5. Chat about this', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

/** 70 columns: the question wraps behind a bar, the first label wraps under itself. */
const LONG = [
  '● Asking scenario long.', RULE70, ' ☐ Long', '',
  '│ This is a deliberately long question text that should wrap across',
  '│ more than one line of the terminal so that the screen parser has to',
  '│ cope with a wrapped question block before the options start?', '',
  '❯ 1. A very long option label that might wrap in narrow panes and', '     still needs to be selected correctly',
  '     And a long description that goes on and on and on to wrap the', '     line in the terminal for testing purposes only',
  '  2. Short', '     tiny', '  3. Type something.', RULE70, '  4. Chat about this', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

/** Options with previews: a box to the right, no free-text row, an unnumbered chat row. */
const PREVIEW = [
  '● Asking scenario preview.', '', RULE160, ' ☐ Layout', '', 'Which layout?', '',
  '❯ 1. Grid                         ┌──────────────────────────────────────────┐',
  '  2. List                         │ +--+--+                                  │',
  '                                  └──────────────────────────────────────────┘', '',
  '                                  Notes: press n to add notes', '', RULE160, '  Chat about this', '',
  'Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel',
].join('\n');

const IDLE = [
  '● User answered Claude\'s questions:', '  ⎿  · Which color do you prefer? → Green', '', RULE160, '❯ ', RULE160,
  '  ⏸ manual mode on · ? for shortcuts · ← for agents',
].join('\n');

test('the dialog is read off real 2.1.282 screens and nothing else', () => {
  const typed = parseClaudeAskScreen(MULTI_TYPED);
  assert.equal(typed.kind, 'question');
  if (typed.kind !== 'question') return;
  assert.equal(typed.question, 'Pick sides?');
  assert.equal(typed.tabs, true);
  assert.equal(typed.multi, true);
  assert.deepEqual(typed.rows.map((row) => [row.n, row.text, row.checked, row.focused]),
    [[1, 'Fries', false, false], [2, 'Salad', true, false], [3, 'onion rings', true, true]]);
  assert.deepEqual(typed.button, { label: 'Next', focused: false });
  assert.deepEqual(typed.chat, { focused: false });

  const review = parseClaudeAskScreen(REVIEW);
  assert.deepEqual(review, { kind: 'review', items: [{ question: 'Pick sides?', answer: 'Salad, onion rings' }, { question: 'Pick a drink?', answer: 'Water' }], focus: 'submit', incomplete: false });

  const chat = parseClaudeAskScreen(CHAT_FOCUSED);
  assert.ok(chat.kind === 'question' && chat.chat?.focused && chat.rows.every((row) => !row.focused) && chat.rows[2].text === 'Type something.');

  const single = parseClaudeAskScreen(SINGLE);
  assert.ok(single.kind === 'question' && !single.tabs && !single.multi && single.rows[2].focused && single.button === null);
  assert.deepEqual(single.kind === 'question' && single.rows.map((row) => row.text), ['Red', 'Green', 'Blue', 'Type something.']);

  const long = parseClaudeAskScreen(LONG);
  assert.ok(long.kind === 'question' && long.question.startsWith('This is a deliberately long question text that should wrap across more than one line'));
  const longAsk: LiveAsk = { id: 'long', questions: [{
    question: 'This is a deliberately long question text that should wrap across more than one line of the terminal so that the screen parser has to cope with a wrapped question block before the options start?',
    header: 'Long', multiSelect: false,
    options: [{ label: 'A very long option label that might wrap in narrow panes and still needs to be selected correctly', description: null, preview: false }, { label: 'Short', description: null, preview: false }],
  }] };
  assert.equal(questionOnScreen(longAsk, long), 0, 'a wrapped label matches by its first line');

  const preview = parseClaudeAskScreen(PREVIEW);
  assert.ok(preview.kind === 'question' && preview.rows.length === 2 && preview.rows[0].text === 'Grid' && preview.chat && !preview.chat.focused);

  assert.deepEqual(parseClaudeAskScreen(IDLE), { kind: 'none' });
  const permission = [RULE160, ' Bash command', '', '   rm -rf build', '', ' Do you want to proceed?', '❯ 1. Yes', '  2. No', RULE160, '', 'Enter to select · Esc to cancel'].join('\n');
  assert.deepEqual(parseClaudeAskScreen(permission), { kind: 'none' }, 'a permission prompt is not a question');
});

test('AskUserQuestion and Codex request_user_input inputs become dock questions', () => {
  assert.deepEqual(parseAskUserQuestion({ questions: [
    { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool', preview: '##' }] },
    { question: '', options: [] },
  ] }), [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [
    { label: 'Red', description: 'warm', preview: false }, { label: 'Blue', description: 'cool', preview: true }] }]);
  assert.equal(parseAskUserQuestion({}), null);
  assert.equal(parseAskUserQuestion({ questions: [{ header: 'x' }] }), null);
  assert.deepEqual(parseCodexQuestions('{"questions":[{"title":"Install both?","options":["Yes","Links only"]},{"title":"Free text?"}]}'), [
    { question: 'Install both?', header: null, multiSelect: false, options: [{ label: 'Yes', description: null, preview: false }, { label: 'Links only', description: null, preview: false }] },
    { question: 'Free text?', header: null, multiSelect: false, options: [] },
  ]);
  assert.equal(parseCodexQuestions('not json'), null);
});

const option = (label: string, description: string | null = null, preview = false) => ({ label, description, preview });
const COLOR: LiveQuestion = { question: 'Which color do you prefer?', header: 'Color', multiSelect: false, options: [option('Red', 'A warm color'), option('Green', 'A natural color'), option('Blue', 'A cool color')] };
const FRUIT: LiveQuestion = { question: 'Which fruits should I buy?', header: 'Fruits', multiSelect: true, options: [option('Apple', 'Crunchy'), option('Banana', 'Soft'), option('Cherry', 'Small'), option('Date', 'Sweet')] };

test('an answer is a label, a set of labels, or the human’s own words', () => {
  assert.deepEqual(planAnswer(COLOR, 'Blue'), { kind: 'choice', index: 2 });
  assert.deepEqual(planAnswer(COLOR, ' green '), { kind: 'choice', index: 1 });
  assert.deepEqual(planAnswer(COLOR, 'Purple, please'), { kind: 'other', text: 'Purple, please' });
  assert.deepEqual(planAnswer(FRUIT, 'Cherry, Apple'), { kind: 'choices', indices: [0, 2], other: null });
  assert.deepEqual(planAnswer(FRUIT, 'Banana'), { kind: 'choices', indices: [1], other: null });
  assert.deepEqual(planAnswer(FRUIT, 'Apple, but only green ones'), { kind: 'choices', indices: [0], other: 'but only green ones' });
  assert.deepEqual(planAnswer(FRUIT, 'kiwi, mango'), { kind: 'choices', indices: [], other: 'kiwi, mango' });
  assert.deepEqual(planAnswer(FRUIT, 'Date, kiwi, Apple, mango'), { kind: 'choices', indices: [0, 3], other: 'kiwi, mango' });
  assert.deepEqual(planAnswer(FRUIT, 'Apple,\nand pears'), { kind: 'choices', indices: [], other: 'Apple,\nand pears' }, 'a multi-line answer is typed whole');
  const preview: LiveQuestion = { question: 'Layout?', header: null, multiSelect: false, options: [option('Grid', null, true), option('List', null, true)] };
  assert.deepEqual(planAnswer(preview, 'List'), { kind: 'choice', index: 1 });
  assert.throws(() => planAnswer(preview, 'cards please'), (error: unknown) => error instanceof HttpError && error.status === 409);
  assert.throws(() => planAnswer(COLOR, '   '), (error: unknown) => error instanceof HttpError && error.status === 400);
  assert.equal(liveAnswerText(' Here ', ['/tmp/u/a.jpg']), 'Here\nAttached photo (use your image/file reading tool to inspect): "/tmp/u/a.jpg"');
});

// ------------------------------------------- a Claude Code TUI, as measured

type Pick = { selected: number | 'other' | null; other: string; order: Array<number | 'other'> };

/**
 * The AskUserQuestion dialog of Claude Code 2.1.282 as measured with the real
 * binary: the same rows, glyphs and footers, and the same key handling (↑
 * wraps from the first row, ↓ runs into "Chat about this", Enter picks and
 * moves on, Space ticks, typing lands only in the focused free-text field,
 * ←/→ switch questions, Cancel/Esc decline the call).
 */
class FakeClaude implements PaneIO {
  state: 'question' | 'review' | 'answered' | 'declined' | 'chat' = 'question';
  current = 0;
  focus = 0;
  reviewFocus = 0;
  picks: Pick[];
  keys: string[] = [];
  answers: Record<string, string> | null = null;
  copyMode = false;
  /** Captures that still show the screen from before the last key. */
  lag = 0;
  /** Keys swallowed before any takes effect (the dialog's typing guard). */
  refuse = 0;
  private stale: string | null = null;
  private staleReads = 0;

  constructor(readonly questions: LiveQuestion[], readonly above: string[] = ['❯ do the thing', '', '● Asking.']) {
    this.picks = questions.map(() => ({ selected: null, other: '', order: [] }));
  }

  private get q() { return this.questions[this.current]; }
  private get preview() { return this.q.options.some((o) => o.preview); }
  private get otherRow() { return this.preview ? -1 : this.q.options.length; }
  private get buttonRow() { return this.q.multiSelect ? this.q.options.length + 1 : -1; }
  private get chatRow() { return this.q.options.length + (this.preview ? 0 : 1) + (this.q.multiSelect ? 1 : 0); }
  private answered(i: number) {
    const pick = this.picks[i];
    return this.questions[i].multiSelect ? pick.order.length > 0 : pick.selected !== null;
  }
  answerOf(i: number): string {
    const pick = this.picks[i];
    const q = this.questions[i];
    // 2.1.282 quotes typed words that contain a comma, so the list stays readable.
    if (q.multiSelect) return pick.order.map((entry) => (entry === 'other' ? (pick.other.includes(',') ? `"${pick.other}"` : pick.other) : q.options[entry].label)).join(', ');
    return pick.selected === 'other' ? pick.other : pick.selected === null ? '' : q.options[pick.selected].label;
  }

  async capture(): Promise<string> {
    if (this.stale !== null && this.staleReads > 0) { this.staleReads--; return this.stale; }
    this.stale = null;
    return this.render();
  }
  async inCopyMode() { return this.copyMode; }
  async key(key: string) {
    this.keys.push(key);
    if (this.refuse > 0) { this.refuse--; return; }
    const before = this.render();
    this.apply(key);
    if (this.lag) { this.stale = before; this.staleReads = this.lag; }
  }
  async paste(text: string) {
    this.keys.push(`paste:${text}`);
    const before = this.render();
    this.type(text);
    if (this.lag) { this.stale = before; this.staleReads = this.lag; }
  }

  private type(text: string) {
    if (this.state !== 'question' || this.focus !== this.otherRow) return;
    const pick = this.picks[this.current];
    pick.other += text;
    if (this.q.multiSelect) {
      if (pick.other && !pick.order.includes('other')) pick.order.push('other');
      if (!pick.other) pick.order = pick.order.filter((entry) => entry !== 'other');
    }
  }

  private advance() {
    if (this.questions.length === 1 && !this.q.multiSelect) { this.finish(); return; }
    if (this.current < this.questions.length - 1) this.show(this.current + 1);
    else { this.state = 'review'; this.reviewFocus = 0; }
  }
  private show(index: number) {
    this.state = 'question';
    this.current = index;
    const selected = this.picks[index].selected;
    this.focus = typeof selected === 'number' ? selected : 0;
  }
  private finish() {
    this.state = 'answered';
    this.answers = Object.fromEntries(this.questions.map((q, i) => [q.question, this.answerOf(i)]));
  }

  private apply(key: string) {
    if (this.state === 'review') {
      if (key === 'Up') this.reviewFocus = 0;
      else if (key === 'Down') this.reviewFocus = 1;
      else if (key === 'Enter') { if (this.reviewFocus === 0) this.finish(); else this.state = 'declined'; }
      else if (key === 'Left' || key === 'BTab') this.show(this.questions.length - 1);
      else if (key === 'Escape') this.state = 'declined';
      return;
    }
    if (this.state !== 'question') return;
    const pick = this.picks[this.current];
    const inField = this.focus === this.otherRow;
    switch (key) {
      case 'Up': this.focus = this.focus === 0 ? (this.preview ? this.q.options.length - 1 : this.otherRow) : this.focus - 1; return;
      case 'Down': this.focus = Math.min(this.chatRow, this.focus + 1); return;
      case 'Escape': this.state = 'declined'; return;
      case 'Space':
        if (inField) { this.type(' '); return; }
        if (this.q.multiSelect && this.focus < this.q.options.length) this.toggle(this.focus);
        return;
      case 'C-u': if (inField) { pick.other = ''; this.type(''); } return;
      case 'Tab': case 'Right':
        if (key === 'Tab' && inField) { this.focus++; return; }
        if (inField || this.questions.length === 1) return;
        if (this.current < this.questions.length - 1) this.show(this.current + 1); else { this.state = 'review'; this.reviewFocus = 0; }
        return;
      case 'BTab': case 'Left':
        if (inField || this.questions.length === 1) return;
        if (this.current > 0) this.show(this.current - 1);
        return;
      case 'Enter':
        if (this.focus === this.chatRow) { this.state = 'chat'; return; }
        if (this.q.multiSelect) {
          if (this.focus === this.buttonRow) this.advance();
          else if (this.focus < this.q.options.length) this.toggle(this.focus);
          return;
        }
        if (inField) { if (pick.other) { pick.selected = 'other'; this.advance(); } return; }
        pick.selected = this.focus;
        this.advance();
        return;
      default:
        if (/^\d$/.test(key)) throw new Error('the driver must never send digits');
    }
  }
  private toggle(index: number) {
    const pick = this.picks[this.current];
    pick.order = pick.order.includes(index) ? pick.order.filter((entry) => entry !== index) : [...pick.order, index];
  }

  render(): string {
    const rule = '─'.repeat(100);
    const lines = [...this.above, rule];
    const tabs = this.questions.length > 1 || this.questions.some((q) => q.multiSelect);
    const chips = this.questions.map((q, i) => `${this.answered(i) ? '☒' : '☐'} ${q.header ?? `Q${i + 1}`}`);
    if (this.state === 'answered' || this.state === 'declined' || this.state === 'chat') {
      return [...this.above, '', '● User answered Claude\'s questions:', '', rule, '❯ ', rule, '  ⏸ manual mode on'].join('\n');
    }
    lines.push(tabs ? `←  ${chips.join('  ')}  ✔ Submit  →` : ` ${chips[0]}`, '');
    if (this.state === 'review') {
      lines.push('Review your answers', '');
      this.questions.forEach((q, i) => lines.push(` ● ${q.question}`, `   → ${this.answerOf(i)}`));
      lines.push('', 'Ready to submit your answers?', '', `${this.reviewFocus === 0 ? '❯' : ' '} 1. Submit answers`, `${this.reviewFocus === 1 ? '❯' : ' '} 2. Cancel`, '');
      return lines.join('\n');
    }
    const q = this.q;
    const pick = this.picks[this.current];
    const mark = (row: number) => (this.focus === row ? '❯' : ' ');
    lines.push(q.question.length > 90 ? `│ ${q.question}` : q.question, '');
    q.options.forEach((o, i) => {
      if (q.multiSelect) lines.push(`${mark(i)} ${i + 1}. [${pick.order.includes(i) ? '✔' : ' '}] ${o.label}`, ...(o.description ? [`         ${o.description}`] : []));
      else lines.push(`${mark(i)} ${i + 1}. ${o.label}${pick.selected === i ? ' ✔' : ''}${o.preview && i === 0 ? '                ┌────┐' : ''}`, ...(o.description && !o.preview ? [`     ${o.description}`] : []));
    });
    if (!this.preview) {
      const n = q.options.length + 1;
      const shown = pick.other.split('\n')[0];
      lines.push(q.multiSelect ? `${mark(this.otherRow)} ${n}. [${pick.order.includes('other') ? '✔' : ' '}] ${shown || 'Type something'}` : `${mark(this.otherRow)} ${n}. ${shown || 'Type something.'}`);
    }
    if (q.multiSelect) lines.push(`${mark(this.buttonRow)}    ${this.current === this.questions.length - 1 ? 'Submit' : 'Next'}`);
    lines.push(rule, this.preview ? `${mark(this.chatRow)} Chat about this` : `${mark(this.chatRow)} ${this.chatRow + 1}. Chat about this`, '');
    lines.push(this.questions.length > 1 ? 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel' : 'Enter to select · ↑/↓ to navigate · Esc to cancel');
    return lines.join('\n');
  }
}

function fakeTiming(): DriveTiming {
  let clock = 0;
  return { pollMs: 10, stepTimeoutMs: 200, appearTimeoutMs: 300, totalTimeoutMs: 30_000, sleep: async (ms) => { clock += ms; }, now: () => clock };
}
const ask = (...questions: LiveQuestion[]): LiveAsk => ({ id: 'toolu_fixture', questions });
const isConflict = (pattern: RegExp) => (error: unknown) => error instanceof HttpError && error.status === 409 && pattern.test(error.message);

test('a lone single-select question is answered by moving to the option and pressing Enter', async () => {
  const tui = new FakeClaude([COLOR]);
  await driveClaudeAsk(tui, ask(COLOR), ['Blue'], fakeTiming());
  assert.deepEqual(tui.answers, { 'Which color do you prefer?': 'Blue' });
  assert.deepEqual(tui.keys, ['Down', 'Down', 'Enter']);
});

test('free text goes into "Type something" as a paste and keeps its line feeds', async () => {
  const tui = new FakeClaude([COLOR]);
  await driveClaudeAsk(tui, ask(COLOR), ['purple haze\nwith "quotes" & ünïcode'], fakeTiming());
  assert.deepEqual(tui.answers, { 'Which color do you prefer?': 'purple haze\nwith "quotes" & ünïcode' });
  assert.deepEqual(tui.keys, ['Down', 'Down', 'Down', 'paste:purple haze\nwith "quotes" & ünïcode', 'Enter']);
});

test('multi-select ticks in option order, then Submit and the review screen', async () => {
  const tui = new FakeClaude([FRUIT]);
  await driveClaudeAsk(tui, ask(FRUIT), ['Cherry, Apple'], fakeTiming());
  assert.deepEqual(tui.answers, { 'Which fruits should I buy?': 'Apple, Cherry' });
  assert.deepEqual(tui.keys, ['Space', 'Down', 'Down', 'Space', 'Down', 'Down', 'Down', 'Enter', 'Enter']);
  const own = new FakeClaude([FRUIT]);
  await driveClaudeAsk(own, ask(FRUIT), ['Banana and a kiwi'], fakeTiming());
  assert.deepEqual(own.answers, { 'Which fruits should I buy?': 'Banana and a kiwi' }, 'own words tick only the free-text row');
});

test('a set of questions is answered in one pass and submitted from the review', async () => {
  const size: LiveQuestion = { question: 'Which size?', header: 'Size', multiSelect: false, options: [option('Small', 'S'), option('Medium', 'M'), option('Large', 'L')] };
  const toppings: LiveQuestion = { question: 'Which toppings?', header: 'Toppings', multiSelect: true, options: [option('Cheese', 'Melted'), option('Ham', 'Smoked'), option('Olives', 'Black')] };
  const drink: LiveQuestion = { question: 'Which drink?', header: 'Drink', multiSelect: false, options: [option('Cola', 'c'), option('Water', 'w')] };
  const tui = new FakeClaude([size, toppings, drink]);
  await driveClaudeAsk(tui, ask(size, toppings, drink), ['Medium', 'Cheese, Olives, onion', 'Water'], fakeTiming());
  assert.deepEqual(tui.answers, { 'Which size?': 'Medium', 'Which toppings?': 'Cheese, Olives, onion', 'Which drink?': 'Water' });
  assert.equal(tui.keys.at(-1), 'Enter');
  assert.ok(!tui.keys.includes('Escape'));
});

test('focus left elsewhere, a slow render and a refused first key do not change the answer', async () => {
  const lagging = new FakeClaude([COLOR]);
  lagging.focus = 4; // "Chat about this"
  lagging.lag = 3;
  await driveClaudeAsk(lagging, ask(COLOR), ['Green'], fakeTiming());
  assert.deepEqual(lagging.answers, { 'Which color do you prefer?': 'Green' });
  assert.deepEqual(lagging.keys, ['Up', 'Up', 'Up', 'Enter']);

  const guarded = new FakeClaude([COLOR]);
  guarded.refuse = 1;
  await driveClaudeAsk(guarded, ask(COLOR), ['Green'], fakeTiming());
  assert.deepEqual(guarded.answers, { 'Which color do you prefer?': 'Green' });
  assert.deepEqual(guarded.keys, ['Down', 'Down', 'Enter'], 'the swallowed Down is sent once more');
});

test('ticks somebody made at the laptop are corrected, a preview question takes its option', async () => {
  const tui = new FakeClaude([FRUIT]);
  tui.picks[0].order = [3, 1]; // Date and Banana ticked by hand
  await driveClaudeAsk(tui, ask(FRUIT), ['Banana'], fakeTiming());
  assert.deepEqual(tui.answers, { 'Which fruits should I buy?': 'Banana' });

  const layout: LiveQuestion = { question: 'Which layout?', header: 'Layout', multiSelect: false, options: [option('Grid', 'Cards', true), option('List', 'Rows', true)] };
  const preview = new FakeClaude([layout]);
  await driveClaudeAsk(preview, ask(layout), ['List'], fakeTiming());
  assert.deepEqual(preview.answers, { 'Which layout?': 'List' });
});

test('a set somebody already went through at the laptop is re-entered before it is submitted', async () => {
  const one: LiveQuestion = { question: 'Pick sides?', header: 'Sides', multiSelect: true, options: [option('Fries', 'f'), option('Salad', 's')] };
  const two: LiveQuestion = { question: 'Pick a drink?', header: 'Drink', multiSelect: false, options: [option('Cola', 'c'), option('Water', 'w')] };
  const tui = new FakeClaude([one, two]);
  tui.picks[0].order = [0];
  tui.picks[1].selected = 0;
  tui.state = 'review';
  await driveClaudeAsk(tui, ask(one, two), ['Salad', 'Water'], fakeTiming());
  assert.deepEqual(tui.answers, { 'Pick sides?': 'Salad', 'Pick a drink?': 'Water' });
});

test('nothing is sent when the pane does not show this question, is in copy mode, or holds a draft', async () => {
  const other = new FakeClaude([{ ...COLOR, question: 'Something else entirely?' }]);
  await assert.rejects(driveClaudeAsk(other, ask(COLOR), ['Red'], fakeTiming()), (error: unknown) => error instanceof HttpError && error.message === NOT_SHOWN);
  assert.deepEqual(other.keys, []);

  const gone = new FakeClaude([COLOR]);
  gone.state = 'answered';
  await assert.rejects(driveClaudeAsk(gone, ask(COLOR), ['Red'], fakeTiming()), (error: unknown) => error instanceof HttpError && error.message === NOT_SHOWN);
  assert.deepEqual(gone.keys, []);

  const copy = new FakeClaude([COLOR]);
  copy.copyMode = true;
  await assert.rejects(driveClaudeAsk(copy, ask(COLOR), ['Red'], fakeTiming()), isConflict(/copy mode/));
  assert.deepEqual(copy.keys, []);

  const draft = new FakeClaude([COLOR]);
  draft.picks[0].other = 'half a thought';
  await assert.rejects(driveClaudeAsk(draft, ask(COLOR), ['my own words'], fakeTiming()), isConflict(/typed into/));
  assert.deepEqual(draft.keys, [], 'the draft is visible on the first read');
  assert.equal(draft.state, 'question');
});

test('a dialog that stops following the keys ends the drive without guessing', async () => {
  const tui = new FakeClaude([COLOR]);
  tui.refuse = 99;
  await assert.rejects(driveClaudeAsk(tui, ask(COLOR), ['Blue'], fakeTiming()), isConflict(/could not confirm/));
  assert.deepEqual(tui.keys, ['Down', 'Down'], 'one retry, then stop');
});

// ------------------------------------------------------------------ the dock

function harness(drive: (io: PaneIO) => Promise<void> = async () => {}) {
  const events: Array<{ method: string; params: any }> = [];
  const driven: Array<{ kind: string; answers: readonly (string | undefined)[] }> = [];
  const dock = new LiveQuestionDock(async (kind, io, _ask, answers) => { driven.push({ kind, answers }); await drive(io); });
  let watched = true;
  const target: LiveTarget = {
    threadId: 'claude-session', kind: 'claude', emit: (method, params) => events.push({ method, params }),
    drive: (operation) => operation({ capture: async () => '', key: async () => {}, paste: async () => {} }),
    watched: () => watched,
  };
  return { dock, events, driven, target, unwatch: () => { watched = false; }, rewatch: () => { watched = true; } };
}
const two: LiveAsk = { id: 'toolu_two', questions: [COLOR, FRUIT] };

test('the dock announces one card per question with stable ids and answers the set at once', async () => {
  const { dock, events, driven, target } = harness();
  dock.sync(target, [two]);
  dock.sync(target, [two]);
  const requested = events.filter((event) => event.method === 'tiller/clarifyRequested').map((event) => event.params);
  assert.equal(requested.length, 2, 'a re-sync announces nothing new');
  assert.deepEqual(requested.map((row) => row.id), [liveClarifyId('claude-session', 'toolu_two', 0), liveClarifyId('claude-session', 'toolu_two', 1)]);
  assert.deepEqual(requested[0], {
    id: requested[0].id, threadId: 'claude-session', question: 'Which color do you prefer?', choices: ['Red', 'Green', 'Blue'], multiSelect: false,
    header: 'Color', options: [{ label: 'Red', description: 'A warm color' }, { label: 'Green', description: 'A natural color' }, { label: 'Blue', description: 'A cool color' }],
  });
  assert.ok(requested.every((row) => row.id > 1e9 && row.id < 1e12));
  assert.deepEqual(dock.list().map((row) => row.id), requested.map((row) => row.id));
  assert.ok(dock.pendingFor('claude-session'));

  assert.deepEqual(await dock.answer(requested[1].id, 'Apple, Date'), { submitted: false, waiting: 1 });
  assert.equal(driven.length, 0, 'the terminal is touched only once every question has an answer');
  assert.deepEqual(events.at(-1), { method: 'tiller/clarifyResolved', params: { id: requested[1].id } });
  assert.deepEqual(dock.list().map((row) => row.id), [requested[0].id]);
  assert.equal(dock.owns(requested[1].id), false);

  assert.deepEqual(await dock.answer(requested[0].id, 'Blue'), { submitted: true, waiting: 0 });
  assert.deepEqual(driven, [{ kind: 'claude', answers: ['Blue', 'Apple, Date'] }]);
  assert.deepEqual(dock.list(), []);
  dock.sync(target, []);
  assert.equal(events.filter((event) => event.method === 'tiller/clarifyResolved').length, 2, 'answered cards are not resolved twice');
  await assert.rejects(dock.answer(requested[0].id, 'Blue'), (error: unknown) => error instanceof HttpError && error.status === 404);
});

test('a failed drive gives the last question back; an answer the terminal cannot take is refused first', async () => {
  let fail = true;
  const { dock, events, target } = harness(async () => { if (fail) throw new HttpError(409, 'conflict', false, 'not now'); });
  dock.sync(target, [{ id: 'toolu_one', questions: [COLOR] }]);
  const id = dock.list()[0].id;
  await assert.rejects(dock.answer(id, 'Red'), /not now/);
  assert.equal(dock.owns(id), true);
  assert.equal(dock.list().length, 1);
  fail = false;
  assert.deepEqual(await dock.answer(id, 'Red'), { submitted: true, waiting: 0 });
  assert.deepEqual(events.filter((event) => event.method === 'tiller/clarifyResolved').map((event) => event.params.id), [id]);

  const layout: LiveQuestion = { question: 'Which layout?', header: null, multiSelect: false, options: [option('Grid', null, true), option('List', null, true)] };
  dock.sync(target, [{ id: 'toolu_preview', questions: [layout] }]);
  const preview = dock.list()[0].id;
  await assert.rejects(dock.answer(preview, 'something else'), (error: unknown) => error instanceof HttpError && error.status === 409);
  assert.equal(dock.owns(preview), true);
});

test('cards leave when their call is answered elsewhere, the session ends, or nothing watches a stale one', async () => {
  const { dock, events, target, unwatch, rewatch } = harness(async () => { throw new HttpError(409, 'conflict', false, NOT_SHOWN); });
  dock.sync(target, [two]);
  const [first, second] = dock.list().map((row) => row.id);
  await dock.answer(first, 'Red');
  dock.sync(target, []);
  assert.deepEqual(events.filter((event) => event.method === 'tiller/clarifyResolved').map((event) => event.params.id), [first, second]);

  dock.sync(target, [two]);
  dock.drop('claude-session');
  assert.deepEqual(dock.list(), []);

  dock.sync(target, [two]);
  dock.retainThreads(new Set(['claude-other']));
  assert.equal(dock.list().length, 2, 'a watched thread is left to its watch');
  unwatch();
  dock.retainThreads(new Set(['claude-other']));
  assert.deepEqual(dock.list(), []);
  rewatch();

  dock.sync(target, [{ id: 'toolu_one', questions: [COLOR] }]);
  const id = dock.list()[0].id;
  await assert.rejects(dock.answer(id, 'Red'), (error: unknown) => error instanceof HttpError && error.message === NOT_SHOWN);
  assert.equal(dock.owns(id), true, 'a watched card stays: another dialog may cover it for a moment');
  unwatch();
  await assert.rejects(dock.answer(id, 'Red'), (error: unknown) => error instanceof HttpError && error.status === 404);
  assert.equal(dock.owns(id), false);
});

test('an answer too long to paste into a terminal is refused before anything is held', async () => {
  const { dock, driven, target } = harness();
  dock.sync(target, [{ id: 'toolu_long', questions: [COLOR] }]);
  const id = dock.list()[0].id;
  await assert.rejects(dock.answer(id, 'x'.repeat(33 * 1024)), (error: unknown) => error instanceof HttpError && error.status === 400);
  assert.equal(dock.owns(id), true);
  assert.deepEqual(driven, []);
});
