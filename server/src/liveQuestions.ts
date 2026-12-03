/**
 * Questions a live terminal agent is parked on, in the clarify dock Tiller's
 * own engines already use (`tiller/clarifyRequested`, GET/POST /api/clarifies,
 * `tiller/clarifyResolved`). Owner 2026-10-24: "ask question on live sessions
 * dont work" — the transcript watcher only pushed "Input needed"; nothing could
 * see the question, let alone answer it.
 *
 * Detection stays with the transcript tails (sessions.ts for Claude Code,
 * terminalSessions.ts for Codex). This module holds the dock entries, one per
 * question, and answers them by driving the TUI through tmux keys — the
 * terminal process stays the only writer of its own transcript. A call is
 * answered once every one of its questions has an answer, as the TUI submits
 * it; Codex's async questions go out one by one, as its TUI sends them.
 *
 * The key protocols were measured on the real binaries — Claude Code 2.1.282
 * (`driveClaudeAsk`) and Codex 0.163.0 (`driveCodexAsync`, `driveCodexSync`) —
 * each pointed at a local mock of its model API so every question shape could
 * be produced on demand, in default and fullscreen TUI at 160, 70 and 50
 * columns, the transcript checked after every answer. Each key is sent alone
 * and its effect read back from the screen before the next: a burst of keys in
 * one write was misrouted (a Space meant for a checkbox landed in the free-text
 * field while focus was still moving).
 */
import { createHash } from 'node:crypto';
import { HttpError } from './httpError.js';

// ------------------------------------------------------------------ shapes

export type LiveOption = { label: string; description: string | null; preview: boolean };
export type LiveQuestion = { question: string; header: string | null; multiSelect: boolean; options: LiveOption[] };
/**
 * One tool call's questions (AskUserQuestion carries up to four), keyed by its call id.
 * Codex: `async` is `request_user_input_async` (questions answered one at a time while the
 * turn runs), `sync` the blocking `request_user_input`; `done` lists questions already answered.
 */
export type LiveAsk = { id: string; questions: LiveQuestion[]; mode?: 'async' | 'sync'; done?: readonly number[] };

/** A dock row, as `tiller/clarifyRequested` and GET /api/clarifies carry it. */
export type LiveClarifyRow = {
  id: number;
  threadId: string;
  question: string;
  /** Option labels, the field every client renders; null means free text only. */
  choices: string[] | null;
  multiSelect: boolean;
  /** Optional additions (old clients ignore them): the chip label and per-option descriptions. */
  header: string | null;
  options: Array<{ label: string; description: string | null }>;
};

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);

/** AskUserQuestion's `input`: `{ questions: [{ question, header, multiSelect, options: [{ label, description, preview? }] }] }`. */
export function parseAskUserQuestion(input: unknown): LiveQuestion[] | null {
  const raw = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(raw)) return null;
  const questions: LiveQuestion[] = [];
  for (const q of raw) {
    const question = text((q as any)?.question);
    if (!question) continue;
    const options = (Array.isArray((q as any).options) ? (q as any).options : [])
      .map((o: any): LiveOption | null => {
        const label = text(o?.label);
        return label ? { label, description: text(o?.description), preview: typeof o?.preview === 'string' && o.preview !== '' } : null;
      })
      .filter((o: LiveOption | null): o is LiveOption => o !== null);
    questions.push({ question, header: text((q as any).header), multiSelect: (q as any).multiSelect === true, options });
  }
  return questions.length ? questions : null;
}

/**
 * Codex's `request_user_input` / `request_user_input_async` arguments: `{ questions: [{ title | question,
 * header?, options?: string[] | { label, description }[] }] }` (0.156–0.163 rollouts carry the string form).
 */
export function parseCodexQuestions(args: unknown): LiveQuestion[] | null {
  let value = args;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  const raw = (value as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(raw)) return null;
  const questions: LiveQuestion[] = [];
  for (const q of raw) {
    const question = text((q as any)?.question) ?? text((q as any)?.title) ?? text((q as any)?.prompt);
    if (!question) continue;
    const options = (Array.isArray((q as any).options) ? (q as any).options : [])
      .map((o: any): LiveOption | null => {
        const label = typeof o === 'string' ? text(o) : text(o?.label);
        return label ? { label, description: typeof o === 'string' ? null : text(o?.description), preview: false } : null;
      })
      .filter((o: LiveOption | null): o is LiveOption => o !== null);
    questions.push({ question, header: text((q as any).header), multiSelect: (q as any).multiSelect === true || (q as any).multi_select === true, options });
  }
  return questions.length ? questions : null;
}

/** Ids clear of approvals (1M+) and the engines' clarifies (Codex 6M+, Hermes 8M+, Claude 9M+),
 * and below the laptop bridge's 1e12 prompt offset, so a forwarded id stays a safe integer. */
const LIVE_ID_BASE = 2_000_000_000;
const LIVE_ID_SPAN = 900_000_000_000;

/**
 * Stable per (thread, call, question): a question re-detected after a helm
 * restart or a re-armed watch keeps its id, so a card a phone still shows
 * answers the same question and clients never list it twice.
 */
export function liveClarifyId(threadId: string, askId: string, index: number): number {
  const digest = createHash('sha256').update(`${threadId}\0${askId}\0${index}`).digest();
  return LIVE_ID_BASE + (digest.readUIntBE(0, 6) % LIVE_ID_SPAN);
}

// ------------------------------------------------------------------ answers

export type AnswerPlan =
  | { kind: 'choice'; index: number }
  | { kind: 'other'; text: string }
  | { kind: 'choices'; indices: number[]; other: string | null };

const conflict = (message: string, retryable = false) => new HttpError(409, 'conflict', retryable, message);
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * How one dock answer becomes terminal input. An answer that is an option
 * label picks it; anything else is the human's own words, typed into "Type
 * something" verbatim. A multi-select answer is read as its ", "-separated
 * parts (both clients join picks that way): parts that are labels are ticked
 * and the rest typed, so the terminal's own answer — ticked labels, then the
 * typed words, joined by ", " — reads as the human wrote it. (Typed whole,
 * "Salad, onion rings" came back quoted: 2.1.282 quotes a typed multi-select
 * answer that contains a comma.)
 */
export function planAnswer(question: LiveQuestion, answer: string): AnswerPlan {
  const value = answer.trim();
  if (!value) throw new HttpError(400, 'invalid', false, 'Write an answer.');
  const labels = question.options.map((option) => option.label);
  const exact = labels.findIndex((label) => label === value);
  const index = exact >= 0 ? exact : labels.findIndex((label) => same(label, value));
  if (!question.multiSelect) {
    if (index >= 0) return { kind: 'choice', index };
    if (question.options.some((option) => option.preview)) {
      throw conflict('This question only takes one of its options in the terminal. Pick one of them.');
    }
    return { kind: 'other', text: value };
  }
  if (index >= 0) return { kind: 'choices', indices: [index], other: null };
  const parts = value.includes('\n') ? [value] : value.split(/\s*,\s*/).filter(Boolean);
  const picked = parts.map((part) => labels.findIndex((label) => same(label, part)));
  if (!picked.some((i) => i >= 0)) return { kind: 'choices', indices: [], other: value };
  const rest = parts.filter((_, i) => picked[i] < 0);
  return {
    kind: 'choices',
    indices: [...new Set(picked.filter((i) => i >= 0))].sort((a, b) => a - b),
    other: rest.length ? rest.join(', ') : null,
  };
}

// ----------------------------------------------------- the Claude Code screen

export type ClaudeRow = { n: number; text: string; checked: boolean | null; focused: boolean };
export type ClaudeAskScreen =
  | {
    kind: 'question';
    question: string;
    /** The tab strip (`← ☐ Size ☐ Toppings ✔ Submit →`): more than one question, or a multi-select. */
    tabs: boolean;
    rows: ClaudeRow[];
    /** Multi-select's own Next/Submit row under the options. */
    button: { label: string; focused: boolean } | null;
    chat: { focused: boolean } | null;
    multi: boolean;
  }
  | { kind: 'review'; items: Array<{ question: string; answer: string }>; focus: 'submit' | 'cancel' | null; incomplete: boolean }
  | { kind: 'none' };

const RULE = /^─{10,}$/;
const POINTER = '[❯›>]';
const ROW = new RegExp(`^(${POINTER}| ) (\\d{1,2})\\. (.*)$`);
const BUTTON = new RegExp(`^(${POINTER}| ) {3,}(Submit|Next)$`);
const CHAT = new RegExp(`^(${POINTER}| ) +(?:\\d{1,2}\\. )?Chat about this$`);
const FOOTER = /^Enter to select\b/;
const CHECKBOX = /^\[([ ✔✓x])\] ?(.*)$/;
const PLACEHOLDER = /^Type something\.?$/;

const isPointer = (mark: string) => mark !== ' ';
/** A preview question draws its box to the right of the option rows; a revisited
 * single-select question marks its earlier pick with a trailing ✔. */
const stripPreview = (row: string) => row.replace(/\s{2,}[┌│└├].*$/, '').replace(/ ✔$/, '').trimEnd();

/**
 * Read the AskUserQuestion dialog off a `capture-pane -p` screen. Measured
 * layout (2.1.282, identical in default and fullscreen TUI):
 *
 *   ──────────────────────────────────────────────   rule that opens the dialog
 *   ←  ☐ Size  ☒ Toppings  ✔ Submit  →               chips; a lone single-select shows ` ☐ Color`
 *
 *   Which toppings?                                  wraps; a long one is drawn with a `│ ` bar
 *
 *   ❯ 1. [ ] Cheese                                  `❯` marks focus; multi-select rows carry [ ]/[✔]
 *            Melted                                  description (and wrapped label) lines, indented
 *     2. [✔] Ham
 *     3. [ ] Type something                          free text: "Type something." (single) or the typed words
 *        Submit                                      multi-select only: Next, or Submit on the last question
 *   ──────────────────────────────────────────────
 *     4. Chat about this
 *
 *   Enter to select · Tab/Arrow keys to navigate · Esc to cancel
 *
 * The review screen ("Review your answers", `● question` / `→ answer`, then
 * `❯ 1. Submit answers` / `2. Cancel`) follows the last question of a set.
 */
export function parseClaudeAskScreen(screen: string): ClaudeAskScreen {
  const lines = screen.replace(/\r/g, '').split('\n').map((line) => line.replace(/\s+$/, ''));
  const footer = lastIndex(lines, (line) => FOOTER.test(line));
  const review = lastIndex(lines, (line) => line === 'Review your answers');
  if (review > footer) return parseReview(lines, review);
  if (footer < 0) return { kind: 'none' };
  const lower = lastIndex(lines, (line) => RULE.test(line), footer);
  const upper = lower < 0 ? -1 : lastIndex(lines, (line) => RULE.test(line), lower);
  if (upper < 0) return { kind: 'none' };
  const body = lines.slice(upper + 1, lower);
  const head = body.findIndex((line) => line.trim() !== '');
  // A permission prompt shares the frame; only the question dialog has chips.
  if (head < 0 || !/[☐☒]/.test(body[head])) return { kind: 'none' };
  const tabs = /✔ Submit/.test(body[head]) || body[head].trimStart().startsWith('←');
  let at = head + 1;
  const question: string[] = [];
  for (; at < body.length && !ROW.test(body[at]); at++) {
    const line = body[at].replace(/^│ ?/, '').trim();
    if (line) question.push(line);
  }
  const rows: ClaudeRow[] = [];
  let button: { label: string; focused: boolean } | null = null;
  for (; at < body.length; at++) {
    const row = ROW.exec(body[at]);
    if (row) {
      const label = stripPreview(row[3]);
      const box = CHECKBOX.exec(label);
      rows.push({ n: Number(row[2]), text: box ? box[2] : label, checked: box ? box[1] !== ' ' : null, focused: isPointer(row[1]) });
      continue;
    }
    const submit = BUTTON.exec(body[at]);
    if (submit) button = { label: submit[2], focused: isPointer(submit[1]) };
  }
  if (!rows.length) return { kind: 'none' };
  let chat: { focused: boolean } | null = null;
  for (const line of lines.slice(lower + 1, footer)) {
    const match = CHAT.exec(line);
    if (match) chat = { focused: isPointer(match[1]) };
  }
  return { kind: 'question', question: question.join(' '), tabs, rows, button, chat, multi: rows.some((row) => row.checked !== null) };
}

function parseReview(lines: string[], from: number): ClaudeAskScreen {
  const items: Array<{ question: string; answer: string }> = [];
  let field: 'question' | 'answer' | null = null;
  let focus: 'submit' | 'cancel' | null = null;
  let incomplete = false;
  for (const line of lines.slice(from + 1)) {
    if (/You have not answered all questions/.test(line)) { incomplete = true; continue; }
    const row = ROW.exec(line);
    if (row && /^(Submit answers|Cancel)$/.test(row[3].trim())) {
      if (isPointer(row[1])) focus = row[3].trim() === 'Cancel' ? 'cancel' : 'submit';
      field = null;
      continue;
    }
    const asked = /^ ● (.*)$/.exec(line);
    if (asked) { items.push({ question: asked[1].trim(), answer: '' }); field = 'question'; continue; }
    const answered = /^ {2,}→ (.*)$/.exec(line);
    if (answered && items.length) { items[items.length - 1].answer = answered[1].trim(); field = 'answer'; continue; }
    if (/^ {3,}\S/.test(line) && field && items.length) {
      const item = items[items.length - 1];
      item[field] = `${item[field]} ${line.trim()}`;
      continue;
    }
    if (line.trim()) field = null;
  }
  return { kind: 'review', items, focus, incomplete };
}

function lastIndex(lines: string[], test: (line: string) => boolean, before = lines.length): number {
  for (let i = Math.min(before, lines.length) - 1; i >= 0; i--) if (test(lines[i])) return i;
  return -1;
}

/** Letters and digits only: wrapping, `│` bars, markdown and punctuation do not decide a match. */
const loose = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function sameText(shown: string, wanted: string): boolean {
  const a = loose(shown);
  const b = loose(wanted);
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 16 && (a.startsWith(b) || b.startsWith(a)));
}

/** Which of the call's questions the dialog shows, or -1 when it shows something else. */
export function questionOnScreen(ask: LiveAsk, screen: ClaudeAskScreen): number {
  if (screen.kind !== 'question') return -1;
  return ask.questions.findIndex((question) => sameText(screen.question, question.question)
    && screen.rows.length >= question.options.length
    && question.options.every((option, i) => {
      const shown = loose(screen.rows[i].text);
      return shown !== '' && loose(option.label).startsWith(shown);
    }));
}

function reviewIsOurs(ask: LiveAsk, screen: ClaudeAskScreen): boolean {
  return screen.kind === 'review' && screen.items.length === ask.questions.length
    && ask.questions.every((question, i) => sameText(screen.items[i].question, question.question));
}

/** `shown` (a review line, maybe wrapped or cut) says `expected`. */
function startsAlike(shown: string, expected: string): boolean {
  const a = loose(shown);
  const b = loose(expected);
  if (!b) return true; // nothing comparable (emoji-only words): the row count already matched
  return a === b || a.startsWith(b) || (a.length >= Math.min(b.length, 24) && b.startsWith(a));
}

/** Whether the review screen lists what this plan entered. */
export function reviewSays(question: LiveQuestion, plan: AnswerPlan, shown: string): boolean {
  if (plan.kind === 'choice') return loose(shown) === loose(question.options[plan.index].label);
  if (plan.kind === 'other') return startsAlike(shown, plan.text);
  const labels = plan.indices.map((i) => question.options[i].label);
  if (startsAlike(shown, [...labels, ...(plan.other === null ? [] : [plan.other])].join(', '))) return true;
  // Options somebody ticked first keep their own order in the answer.
  const parts = shown.split(/\s*,\s*/).map(loose);
  return plan.other === null && parts.length === labels.length && labels.every((label) => parts.includes(loose(label)));
}

// ---------------------------------------------------------------- the driver

/** One pane, as the driver sees it. Keys are tmux key names (`Down`, `Enter`, `Space`, `C-u`). */
export type PaneIO = {
  capture(): Promise<string>;
  key(key: string): Promise<void>;
  /** Bracketed paste, line feeds kept. */
  paste(text: string): Promise<void>;
  inCopyMode?(): Promise<boolean>;
};

export type DriveTiming = {
  /** Between screen reads while a key takes effect. */
  pollMs: number;
  /** How long one key may take to show; then it is sent once more, then the drive stops. */
  stepTimeoutMs: number;
  /** How long the dialog may take to appear before the answer is refused. */
  appearTimeoutMs: number;
  /** A whole drive's budget: past it no further key is sent (the laptop bridge waits 45 s for an answer). */
  totalTimeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

const realTiming: DriveTiming = {
  pollMs: 60,
  stepTimeoutMs: 2500,
  appearTimeoutMs: 3000,
  totalTimeoutMs: 30_000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
};

export const NOT_SHOWN = 'The laptop terminal is not showing this question right now. Nothing was sent; answer it there, or retry once it is on screen.';
const COPY_MODE = 'Exit tmux copy mode on the laptop before answering. Nothing was sent.';
const DRAFT = 'Someone has typed into this question’s answer field in the laptop terminal. Tiller left it untouched; finish it there.';

/** Keys were sent but the screen stopped following: never guess further. */
class StuckError extends HttpError {
  constructor(detail: string) {
    super(409, 'conflict', false, `Tiller started answering in the laptop terminal but could not confirm it (${detail}). Check the terminal; nothing more was sent.`);
  }
}

/**
 * Keys for one drive: each is sent alone and its effect read back before the
 * next (see the module note). A key the dialog swallowed — it ignores input
 * right after somebody typed — is sent once more. Before the first key a
 * mismatch means "not on screen, nothing sent"; after it, never guess further.
 */
function keypad<S>(io: PaneIO, timing: DriveTiming, read: () => Promise<S>) {
  let sent = false;
  const deadline = timing.now() + timing.totalTimeoutMs;
  const poll = async (until: (screen: S) => boolean, timeoutMs: number): Promise<S | null> => {
    const deadline = timing.now() + timeoutMs;
    for (;;) {
      const screen = await read();
      if (until(screen)) return screen;
      if (timing.now() >= deadline) return null;
      await timing.sleep(timing.pollMs);
    }
  };
  return {
    poll,
    get sent() { return sent; },
    refuse: (detail: string, before = NOT_SHOWN) => (sent ? new StuckError(detail) : conflict(before)),
    async press(key: string, until: (screen: S) => boolean, what: string): Promise<S> {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (timing.now() > deadline) throw new StuckError(`the terminal answered too slowly while ${what}`);
        await io.key(key);
        sent = true;
        const screen = await poll(until, timing.stepTimeoutMs);
        if (screen) return screen;
      }
      throw new StuckError(what);
    },
    async paste(text: string): Promise<void> { await io.paste(text); sent = true; },
  };
}

/**
 * Answer one AskUserQuestion call in a Claude Code 2.1.282 pane. Verified key
 * protocol:
 *
 * - ↑/↓ move focus one row (↑ on the first row wraps to the last, ↓ past the
 *   list reaches "Chat about this"); the driver only ever moves toward its
 *   target, one key at a time, and reads the new focus back.
 * - Single-select: Enter on an option picks it and moves on — to the next
 *   question, to the review screen after the last one, or straight to the
 *   answer when it is the only question.
 * - Multi-select: Space (or Enter) toggles the focused option; the answer is
 *   the ticked labels joined by ", " in the order ticked, so ticks go in
 *   option order. Enter on the Next/Submit row under the options moves on.
 * - Free text: focus "Type something", paste (bracketed, LF kept: an 8 KB,
 *   30-line paste arrives verbatim), Enter. In multi-select typing ticks it.
 * - ←/→ (or Tab) switch questions in a set — never from the free-text field,
 *   where they move the cursor.
 * - Review screen: Enter on "1. Submit answers". "2. Cancel" and Esc decline
 *   the whole call ("User declined to answer questions"); neither is sent.
 * - Digits pick rows too, but type into the free-text field when it has focus,
 *   and land in the prompt when the dialog is gone; they are never used.
 */
export async function driveClaudeAsk(io: PaneIO, ask: LiveAsk, answers: readonly string[], timing: DriveTiming = realTiming): Promise<void> {
  const plans = ask.questions.map((question, i) => planAnswer(question, answers[i] ?? ''));
  if (await io.inCopyMode?.()) throw conflict(COPY_MODE);
  const read = async () => parseClaudeAskScreen(await io.capture());
  const REVIEW = ask.questions.length;
  const where = (screen: ClaudeAskScreen) => screen.kind === 'review' ? (reviewIsOurs(ask, screen) ? REVIEW : -1) : questionOnScreen(ask, screen);

  const keys = keypad(io, timing, read);
  const { poll, refuse } = keys;
  const press = (key: string, until: (screen: ClaudeAskScreen) => boolean, what: string) => keys.press(key, until, what);

  type Question = Extract<ClaudeAskScreen, { kind: 'question' }>;
  // Focusable rows in screen order: options, "Type something", Next/Submit, "Chat about this".
  const focusables = (screen: Question) => [
    ...screen.rows.map((row) => row.focused),
    ...(screen.button ? [screen.button.focused] : []),
    ...(screen.chat ? [screen.chat.focused] : []),
  ];
  const focusOf = (screen: ClaudeAskScreen) => (screen.kind === 'question' ? focusables(screen).indexOf(true) : -1);

  /** Move focus to `target` (a focusable index) on question `index`, one key at a time, always toward it. */
  const focus = async (screen: ClaudeAskScreen, index: number, target: number): Promise<Question> => {
    for (let guard = 0; guard < 16; guard++) {
      if (screen.kind !== 'question' || where(screen) !== index) throw refuse('the question changed under the cursor');
      const at = focusOf(screen);
      if (at < 0) throw refuse('no focused row');
      if (at === target) return screen;
      const down = at < target;
      screen = await press(down ? 'Down' : 'Up', (next) => {
        if (where(next) !== index) return false;
        const moved = focusOf(next);
        return moved >= 0 && (down ? moved > at : moved < at);
      }, 'moving to an option');
    }
    throw new StuckError('moving to an option');
  };

  const advanced = (index: number) => (screen: ClaudeAskScreen) => where(screen) !== index;

  /** Paste the human's words into the focused, empty "Type something" row and see them arrive. */
  const typeOther = async (screen: Question, index: number, row: number, words: string): Promise<Question> => {
    const field = screen.rows[row];
    if (!field) throw refuse('no free-text row');
    if (!PLACEHOLDER.test(field.text) && field.text !== '') throw refuse('the answer field is not empty', DRAFT);
    await keys.paste(words);
    const whole = loose(words);
    const typed = await poll((next) => {
      if (next.kind !== 'question' || where(next) !== index || !next.rows[row]) return false;
      const raw = next.rows[row].text;
      if (raw === '' || PLACEHOLDER.test(raw)) return false;
      // The row shows the field's first visual line (a long answer wraps below it).
      const shown = loose(raw);
      return !whole || (shown !== '' && whole.includes(shown));
    }, timing.stepTimeoutMs);
    if (!typed || typed.kind !== 'question') throw new StuckError('the typed answer did not appear');
    return typed;
  };

  const answer = async (screen: Question, index: number): Promise<ClaudeAskScreen> => {
    const question = ask.questions[index];
    const plan = plans[index];
    const other = question.options.length; // the "Type something" row
    if (screen.multi !== question.multiSelect) throw refuse('the question changed shape');
    if (plan.kind === 'choice') {
      screen = await focus(screen, index, plan.index);
      return press('Enter', advanced(index), 'picking an option');
    }
    if (plan.kind === 'other') {
      // A draft in the field is visible without focusing it: refuse before any key.
      const draft = screen.rows[other]?.text ?? '';
      if (draft !== '' && !PLACEHOLDER.test(draft)) throw refuse('the answer field is not empty', DRAFT);
      screen = await focus(screen, index, other);
      screen = await typeOther(screen, index, other, plan.text);
      return press('Enter', advanced(index), 'submitting the typed answer');
    }
    const field = screen.rows[other];
    if (plan.other === null && field?.checked) throw refuse('the answer field is not empty', DRAFT);
    if (plan.other !== null && field && !PLACEHOLDER.test(field.text) && field.text !== '') throw refuse('the answer field is not empty', DRAFT);
    for (let option = 0; option < question.options.length; option++) {
      const want = plan.indices.includes(option);
      if (screen.rows[option].checked === want) continue;
      screen = await focus(screen, index, option);
      screen = await press('Space', (next) => next.kind === 'question' && where(next) === index && next.rows[option]?.checked === want, 'ticking an option') as Question;
    }
    if (plan.other !== null) {
      screen = await focus(screen, index, other);
      screen = await typeOther(screen, index, other, plan.other);
    }
    if (!screen.button) throw refuse('no Next/Submit row');
    screen = await focus(screen, index, screen.rows.length);
    return press('Enter', advanced(index), 'leaving the question');
  };

  let screen = await poll((next) => where(next) !== -1, timing.appearTimeoutMs);
  if (!screen) throw conflict(NOT_SHOWN, true);
  const done = new Set<number>();
  let submitted = false;
  for (let guard = 0; guard < 40; guard++) {
    const at = where(screen);
    if (at === -1) {
      // The dialog closed: on the final Enter of a lone single-select question, or on Submit answers.
      if (done.size === ask.questions.length && (submitted || ask.questions.length === 1)) return;
      throw refuse('the question left the screen');
    }
    const pending = ask.questions.findIndex((_, i) => !done.has(i));
    if (at === REVIEW) {
      if (screen.kind !== 'review') throw new StuckError('review');
      if (pending >= 0) {
        // Somebody at the laptop went through the set first: back to what is still ours to enter.
        screen = await press('Left', (next) => where(next) >= 0 && where(next) < REVIEW, 'returning to the questions');
        continue;
      }
      const review = screen;
      if (review.incomplete) throw new StuckError('the terminal reports unanswered questions');
      if (!ask.questions.every((question, i) => reviewSays(question, plans[i], review.items[i].answer))) {
        throw new StuckError('the review screen lists different answers');
      }
      if (review.focus === 'cancel') screen = await press('Up', (next) => next.kind === 'review' && next.focus === 'submit', 'focusing Submit answers');
      if (screen.kind !== 'review' || screen.focus !== 'submit') throw new StuckError('Submit answers is not focused');
      screen = await press('Enter', (next) => where(next) !== REVIEW, 'submitting the answers');
      submitted = true;
      continue;
    }
    if (screen.kind !== 'question') throw new StuckError('unexpected screen');
    if (done.has(at)) {
      if (pending < 0) {
        // Every answer is in and the set is showing one of them again: the review is one tab to the right.
        screen = await press('Right', (next) => where(next) !== at, 'moving to the review');
        continue;
      }
      // ←/→ move the cursor inside the free-text field: step out of it first.
      const options = ask.questions[at].options.length;
      if (focusOf(screen) >= options) screen = await focus(screen, at, Math.max(0, options - 1));
      screen = await press(pending < at ? 'Left' : 'Right', (next) => where(next) !== at, 'switching questions');
      continue;
    }
    screen = await answer(screen, at);
    done.add(at);
  }
  throw new StuckError('too many steps');
}

// ------------------------------------------------------------ the Codex screens

/** `› 1. Small` (focused) / `  2. Large`, indented under the panel. */
const CODEX_ROW = /^\s+([›>]|\s) (\d{1,2})\. (.*)$/;

export type CodexRow = { n: number; text: string; focused: boolean };
export type CodexAsyncScreen =
  | { kind: 'indicator'; count: number; queued: string[] }
  | {
    kind: 'panel';
    /** Question lines, then (a question with no options) its answer field. */
    text: string[];
    rows: CodexRow[];
    /** `shift+← next question` / `shift+→ prev question` in the hint. */
    next: boolean;
    prev: boolean;
    queued: string[];
  }
  | { kind: 'none'; queued: string[] };

/**
 * Codex 0.163.0's `request_user_input_async`, measured on the real TUI: while
 * the asking turn runs, the bottom pane shows
 *
 *   • Queued follow-up inputs
 *     ? 2 questions
 *       shift+← to answer
 *
 * and shift+← opens the panel (`1 of 2`, the question, `› 1. Small` rows, a
 * last `Other` row; a question without options shows a `Type your answer`
 * field), hint `enter submit   ^] skip   shift+→ main prompt   shift+← next
 * question`. An answer is queued like a steer — listed as `↳ > <question>`
 * under "Messages to be submitted after next tool call" — and reaches the
 * rollout as a `<send_user_message_question_reply>` message. Once the turn
 * ends the questions are gone from the screen.
 */
export function parseCodexAsyncScreen(screen: string): CodexAsyncScreen {
  const lines = screen.replace(/\r/g, '').split('\n').map((line) => line.replace(/\s+$/, ''));
  const inputs = lastIndex(lines, (line) => /^• Queued follow-up inputs$/.test(line));
  const messages = lastIndex(lines, (line) => /^• Messages to be submitted\b/.test(line));
  const queued: string[] = [];
  if (messages >= 0) {
    for (const line of lines.slice(messages + 1, inputs > messages ? inputs : lines.length)) {
      const item = /^\s+↳ > (.*)$/.exec(line);
      if (item) queued.push(item[1].trim());
    }
  }
  if (inputs < 0) return { kind: 'none', queued };
  const after = lines.slice(inputs + 1).filter((line) => line.trim() !== '');
  const waiting = /^\s+\? (\d+) questions?$/.exec(after[0] ?? '');
  if (waiting && /shift\+← to answer/.test(after[1] ?? '')) return { kind: 'indicator', count: Number(waiting[1]), queued };
  const hint = after.findIndex((line) => /^\s+enter submit\b/.test(line));
  if (hint < 0) return { kind: 'none', queued };
  let body = after.slice(0, hint);
  if (/^\s+\d+ of \d+$/.test(body[0] ?? '')) body = body.slice(1);
  const text: string[] = [];
  const rows: CodexRow[] = [];
  for (const line of body) {
    const row = CODEX_ROW.exec(line);
    if (row) rows.push({ n: Number(row[2]), text: row[3].trim(), focused: row[1].trim() !== '' });
    else if (!rows.length && line.trim()) text.push(line.trim());
  }
  return { kind: 'panel', text, rows, next: /shift\+← next question/.test(after[hint]), prev: /shift\+→ prev question/.test(after[hint]), queued };
}

export type CodexSyncScreen =
  | { kind: 'question'; index: number; total: number; question: string; rows: CodexRow[]; notes: { open: boolean; text: string } }
  | { kind: 'none' };

/**
 * Codex 0.163.0's blocking `request_user_input` (Plan mode), measured:
 *
 *     Question 1/3 (3 unanswered)
 *     Which size?
 *
 *     › 1. Small              s
 *       2. Large              l
 *       3. None of the above  Optionally, add details in notes (tab)
 *
 *     tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt
 *
 * Tab opens a notes line (`› Add notes`, then the typed words) for the focused
 * option; Enter submits the question and moves to the next ("enter to submit
 * all" on the last). Esc interrupts the turn and is never sent.
 */
export function parseCodexSyncScreen(screen: string): CodexSyncScreen {
  const lines = screen.replace(/\r/g, '').split('\n').map((line) => line.replace(/\s+$/, ''));
  const head = lastIndex(lines, (line) => /^\s+Question \d+\/\d+ \(\d+ unanswered\)$/.test(line));
  if (head < 0) return { kind: 'none' };
  const [, index, total] = /Question (\d+)\/(\d+)/.exec(lines[head])!;
  const hint = lines.findIndex((line, i) => i > head && /enter to submit (answer|all)/.test(line));
  if (hint < 0) return { kind: 'none' };
  const question: string[] = [];
  const rows: CodexRow[] = [];
  let notes = { open: /^\s*tab or esc to clear notes/.test(lines[hint]), text: '' };
  for (const line of lines.slice(head + 1, hint)) {
    const row = CODEX_ROW.exec(line);
    if (row) { rows.push({ n: Number(row[2]), text: row[3].trim().split(/\s{2,}/)[0], focused: row[1].trim() !== '' }); continue; }
    const field = /^\s+[›>] (.*)$/.exec(line);
    if (rows.length && field) { notes = { ...notes, text: field[1].trim() === 'Add notes' ? '' : field[1].trim() }; continue; }
    if (!rows.length && line.trim()) question.push(line.trim());
  }
  if (!rows.length) return { kind: 'none' };
  return { kind: 'question', index: Number(index), total: Number(total), question: question.join(' '), rows, notes };
}

/** Move the `›` focus of a Codex list to row `target` (0-based), one key at a time. */
async function codexFocus<S extends { kind: string }>(
  keys: ReturnType<typeof keypad<S>>, screen: S, rowsOf: (screen: S) => CodexRow[] | null, target: number,
): Promise<S> {
  for (let guard = 0; guard < 12; guard++) {
    const rows = rowsOf(screen);
    const at = rows ? rows.findIndex((row) => row.focused) : -1;
    if (!rows || at < 0) throw keys.refuse('no focused row');
    if (at === target) return screen;
    const down = at < target;
    screen = await keys.press(down ? 'Down' : 'Up', (next) => {
      const moved = rowsOf(next)?.findIndex((row) => row.focused) ?? -1;
      return moved >= 0 && (down ? moved > at : moved < at);
    }, 'moving to an option');
  }
  throw new StuckError('moving to an option');
}

/** Which of the call's questions an open Codex async panel shows, or -1. */
function codexPanelQuestion(ask: LiveAsk, screen: CodexAsyncScreen): number {
  if (screen.kind !== 'panel') return -1;
  const shown = loose(screen.text.join(' '));
  return ask.questions.findIndex((question) => {
    const want = loose(question.question);
    if (!want || !shown.startsWith(want.slice(0, Math.max(16, Math.min(want.length, 64))))) return false;
    if (!question.options.length) return screen.rows.length === 0;
    return screen.rows.length === question.options.length + 1
      && question.options.every((option, i) => loose(option.label).startsWith(loose(screen.rows[i].text)) && loose(screen.rows[i].text) !== '');
  });
}

/**
 * Answer questions of one Codex `request_user_input_async` call (each is sent
 * on its own, as Codex does): open the panel (shift+←), step to the question
 * (shift+← next, shift+→ previous), pick its row — or select `Other` / the
 * answer field and paste the words (line feeds kept) — and Enter; then the
 * main prompt again (shift+→) if the panel was opened here.
 */
export async function driveCodexAsync(io: PaneIO, ask: LiveAsk, answers: readonly (string | undefined)[], timing: DriveTiming = realTiming): Promise<void> {
  const todo = answers.flatMap((answer, index) => (answer === undefined ? [] : [{ index, plan: planAnswer({ ...ask.questions[index], multiSelect: false }, answer) }]));
  if (await io.inCopyMode?.()) throw conflict(COPY_MODE);
  const keys = keypad(io, timing, async () => parseCodexAsyncScreen(await io.capture()));
  const first = await keys.poll((next) => next.kind !== 'none', timing.appearTimeoutMs);
  if (!first) throw conflict(NOT_SHOWN, true);
  let screen: CodexAsyncScreen = first;
  const opened = screen.kind === 'indicator';
  const rowsOf = (next: CodexAsyncScreen) => (next.kind === 'panel' ? next.rows : null);
  const close = async () => {
    for (let guard = 0; guard < ask.questions.length + 2 && screen.kind === 'panel'; guard++) {
      const from = screen.text.join('\n');
      screen = await keys.press('S-Right', (next) => next.kind !== 'panel' || next.text.join('\n') !== from, 'returning to the main prompt');
    }
  };
  for (const { index, plan } of todo) {
    const question = ask.questions[index];
    if (screen.kind === 'indicator') screen = await keys.press('S-Left', (next) => next.kind === 'panel', 'opening the questions');
    if (screen.kind !== 'panel') throw keys.refuse('the questions panel did not open');
    // Forward first (shift+← next question), then back (shift+→ prev question).
    for (const [key, more] of [['S-Left', (s: CodexAsyncScreen) => s.kind === 'panel' && s.next], ['S-Right', (s: CodexAsyncScreen) => s.kind === 'panel' && s.prev]] as const) {
      for (let guard = 0; guard < ask.questions.length && codexPanelQuestion(ask, screen) !== index && more(screen); guard++) {
        const from = screen.kind === 'panel' ? screen.text.join() : '';
        screen = await keys.press(key, (next) => next.kind === 'panel' && next.text.join() !== from, 'finding the question');
      }
    }
    if (screen.kind !== 'panel' || codexPanelQuestion(ask, screen) !== index) {
      if (opened) await close();
      throw conflict(NOT_SHOWN, true);
    }
    // Sent: the question joins the queued messages (and the panel moves on or closes).
    const queuedBefore = screen.queued.filter((item) => sameText(item, question.question)).length;
    const shown = (next: CodexAsyncScreen) => next.queued.filter((item) => sameText(item, question.question)).length > queuedBefore
      && (next.kind !== 'panel' || codexPanelQuestion(ask, next) !== index);
    if (plan.kind === 'choice') {
      screen = await codexFocus(keys, screen, rowsOf, plan.index);
      screen = await keys.press('Enter', shown, 'submitting the answer');
      continue;
    }
    const words = plan.kind === 'other' ? plan.text : plan.other ?? '';
    const whole = loose(words);
    if (question.options.length) {
      const other = question.options.length;
      if (screen.rows[other]?.text !== 'Other') throw keys.refuse('the answer field is not empty', DRAFT);
      screen = await codexFocus(keys, screen, rowsOf, other);
      await keys.paste(words);
      const typed = await keys.poll((next) => next.kind === 'panel' && next.rows[other] !== undefined && next.rows[other].text !== 'Other'
        && (!whole || whole.includes(loose(next.rows[other].text))), timing.stepTimeoutMs);
      if (!typed) throw new StuckError('the typed answer did not appear');
      screen = typed;
    } else {
      if (!screen.text.includes('Type your answer')) throw keys.refuse('the answer field is not empty', DRAFT);
      await keys.paste(words);
      const typed = await keys.poll((next) => next.kind === 'panel' && !next.text.includes('Type your answer')
        && (!whole || whole.includes(loose(next.text.slice(-1)[0] ?? ''))), timing.stepTimeoutMs);
      if (!typed) throw new StuckError('the typed answer did not appear');
      screen = typed;
    }
    screen = await keys.press('Enter', shown, 'submitting the answer');
  }
  if (opened) await close();
}

/**
 * Answer a Codex `request_user_input` set (all at once, as the TUI submits
 * it): per question, focus the option and Enter — or focus "None of the
 * above", Tab, paste the words into the notes line, Enter. The last Enter
 * ("enter to submit all") sends the set.
 */
export async function driveCodexSync(io: PaneIO, ask: LiveAsk, answers: readonly string[], timing: DriveTiming = realTiming): Promise<void> {
  const plans = ask.questions.map((question, i) => planAnswer({ ...question, multiSelect: false }, answers[i] ?? ''));
  if (await io.inCopyMode?.()) throw conflict(COPY_MODE);
  const keys = keypad(io, timing, async () => parseCodexSyncScreen(await io.capture()));
  const which = (next: CodexSyncScreen) => (next.kind === 'question' && next.total === ask.questions.length
    && sameText(next.question, ask.questions[next.index - 1]?.question ?? '') ? next.index - 1 : -1);
  let screen = await keys.poll((next) => which(next) !== -1, timing.appearTimeoutMs);
  if (!screen) throw conflict(NOT_SHOWN, true);
  const rowsOf = (next: CodexSyncScreen) => (next.kind === 'question' ? next.rows : null);
  const done = new Set<number>();
  for (let guard = 0; guard < ask.questions.length * 3 + 2; guard++) {
    const at = which(screen);
    if (at === -1) {
      if (done.size === ask.questions.length) return; // the set went out on the last Enter
      throw keys.refuse('the question left the screen');
    }
    if (screen.kind !== 'question') throw new StuckError('unexpected screen');
    if (done.has(at)) {
      // Back on an answered question while another waits: ←/→ move between questions.
      if (screen.notes.open) throw new StuckError('the notes line is open');
      screen = await keys.press('Right', (next) => which(next) !== at, 'switching questions');
      continue;
    }
    if (screen.notes.open) {
      if (screen.notes.text) throw keys.refuse('the notes line is not empty', DRAFT);
      screen = await keys.press('Tab', (next) => next.kind === 'question' && !next.notes.open, 'closing the notes line');
    }
    const plan = plans[at];
    const target = plan.kind === 'choice' ? plan.index : (screen as Extract<CodexSyncScreen, { kind: 'question' }>).rows.length - 1;
    screen = await codexFocus(keys, screen, rowsOf, target);
    if (plan.kind === 'other') {
      screen = await keys.press('Tab', (next) => next.kind === 'question' && next.notes.open, 'opening the notes line');
      if (screen.kind !== 'question' || screen.notes.text) throw new StuckError('the notes line is not empty');
      await keys.paste(plan.text);
      const whole = loose(plan.text);
      const typed = await keys.poll((next) => next.kind === 'question' && next.notes.text !== '' && (!whole || whole.includes(loose(next.notes.text))), timing.stepTimeoutMs);
      if (!typed) throw new StuckError('the typed answer did not appear');
      screen = typed;
    }
    const from = at;
    screen = await keys.press('Enter', (next) => which(next) !== from, 'submitting the answer');
    done.add(at);
  }
  throw new StuckError('too many steps');
}

// ------------------------------------------------------------------- the dock

/** Where a group of questions lives and how its terminal is reached. */
export type LiveTarget = {
  threadId: string;
  kind: 'claude' | 'codex';
  /** SSE broadcaster for this thread's clarify events. */
  emit: (method: string, params: unknown) => void;
  /** Run a drive with exclusive use of the validated pane (serialized with every other write to it). */
  drive: <T>(operation: (io: PaneIO) => Promise<T>) => Promise<T>;
  /** Whether a transcript tail still follows this thread (an unwatched card cannot see its own answer). */
  watched?: () => boolean;
};

export type AskDriver = (kind: LiveTarget['kind'], io: PaneIO, ask: LiveAsk, answers: readonly (string | undefined)[]) => Promise<void>;

const defaultDriver: AskDriver = (kind, io, ask, answers) => {
  if (kind === 'claude') return driveClaudeAsk(io, ask, answers.map((answer) => answer ?? ''));
  if (ask.mode === 'async') return driveCodexAsync(io, ask, answers);
  return driveCodexSync(io, ask, answers.map((answer) => answer ?? ''));
};

type Group = {
  key: string;
  ask: LiveAsk;
  target: LiveTarget;
  ids: number[];
  /** Question index → answer held until the whole call can be answered at once. */
  answers: Map<number, string>;
  /** Questions answered in the terminal — by Tiller, or (per the transcript) by anybody. */
  sent: Set<number>;
  queue: Promise<unknown>;
};

/** What one answer may be: it is pasted through a tmux buffer (and Codex sends cap at 32 KiB too). */
const LIVE_ANSWER_MAX_BYTES = 32 * 1024;

/** Codex's async questions are sent one by one, as its TUI does; everything else as one set. */
const eachOnItsOwn = (group: Group) => group.ask.mode === 'async';

export class LiveQuestionDock {
  private readonly groups = new Map<string, Group>();
  private readonly entries = new Map<number, { group: Group; index: number }>();

  constructor(private readonly driver: AskDriver = defaultDriver) {}

  /**
   * The thread's pending calls are exactly `asks`: announce new questions,
   * retire the calls that went away, and settle questions a call reports done.
   */
  sync(target: LiveTarget, asks: readonly LiveAsk[]): void {
    const keep = new Set<string>();
    for (const ask of asks) {
      const key = `${target.threadId}\0${ask.id}`;
      keep.add(key);
      const known = this.groups.get(key);
      if (known) {
        known.target = target;
        for (const index of ask.done ?? []) {
          if (known.sent.has(index)) continue;
          known.sent.add(index);
          if (!known.answers.has(index)) target.emit('tiller/clarifyResolved', { id: known.ids[index] });
        }
        continue;
      }
      const group: Group = { key, ask, target, ids: [], answers: new Map(), sent: new Set(ask.done ?? []), queue: Promise.resolve() };
      for (let index = 0; index < ask.questions.length; index++) {
        let id = liveClarifyId(target.threadId, ask.id, index);
        while (this.entries.has(id)) id = id + 1 < LIVE_ID_BASE + LIVE_ID_SPAN ? id + 1 : LIVE_ID_BASE;
        group.ids.push(id);
        this.entries.set(id, { group, index });
      }
      this.groups.set(key, group);
      for (let index = 0; index < ask.questions.length; index++) {
        if (!group.sent.has(index)) target.emit('tiller/clarifyRequested', this.row(group, index));
      }
    }
    for (const group of [...this.groups.values()]) {
      if (group.target.threadId === target.threadId && !keep.has(group.key)) this.retire(group);
    }
  }

  /** The thread's session ended or changed hands: nothing there waits any more. */
  drop(threadId: string): void {
    for (const group of [...this.groups.values()]) if (group.target.threadId === threadId) this.retire(group);
  }

  /**
   * Keep only threads still live — an inventory sweep, for a session that ended while nothing
   * watched it. A watched thread is left to its watch, which drops its cards itself and sees
   * a session the (memoised) inventory has not caught up with yet.
   */
  retainThreads(alive: ReadonlySet<string>): void {
    for (const group of [...this.groups.values()]) {
      if (!alive.has(group.target.threadId) && !group.target.watched?.()) this.retire(group);
    }
  }

  private open(group: Group, index: number): boolean {
    return !group.sent.has(index) && !group.answers.has(index);
  }

  owns(id: number): boolean {
    const entry = this.entries.get(id);
    return Boolean(entry && this.open(entry.group, entry.index));
  }

  /**
   * Whether an open question dialog holds the terminal's input (Claude's AskUserQuestion, Codex's
   * blocking request_user_input): a pasted message and Enter there would pick whatever has focus.
   * Codex's async questions sit beside its prompt and block nothing.
   */
  blocks(threadId: string): boolean {
    for (const group of this.groups.values()) {
      if (group.target.threadId === threadId && group.ask.mode !== 'async' && group.ask.questions.some((_, index) => !group.sent.has(index))) return true;
    }
    return false;
  }

  /** Whether the thread is parked on a question the dock knows about. */
  pendingFor(threadId: string): boolean {
    for (const group of this.groups.values()) {
      if (group.target.threadId === threadId && group.ask.questions.some((_, index) => !group.sent.has(index))) return true;
    }
    return false;
  }

  /** Unanswered questions, for reconnect hydration (GET /api/clarifies). */
  list(): LiveClarifyRow[] {
    const rows: LiveClarifyRow[] = [];
    for (const group of this.groups.values()) {
      for (let index = 0; index < group.ask.questions.length; index++) if (this.open(group, index)) rows.push(this.row(group, index));
    }
    return rows;
  }

  /**
   * Answer one dock question. Until every question of the call has an answer
   * the answer is only held (and the card resolved), exactly as Claude-thread
   * clarifies do; the last one drives the terminal for the whole set. (Codex's
   * async questions go out one by one.) A drive that fails gives the question
   * back, with the reason.
   */
  answer(id: number, answer: string): Promise<{ submitted: boolean; waiting: number }> {
    const entry = this.entries.get(id);
    if (!entry) return Promise.reject(new HttpError(404, 'not_found', false, 'That question is gone.'));
    const { group, index } = entry;
    const run = group.queue.catch(() => {}).then(() => this.answerNow(group, index, id, answer));
    group.queue = run;
    return run;
  }

  private async answerNow(group: Group, index: number, id: number, answer: string): Promise<{ submitted: boolean; waiting: number }> {
    if (this.groups.get(group.key) !== group) throw new HttpError(404, 'not_found', false, 'That question is gone.');
    const unsent = () => group.ask.questions.filter((_, i) => !group.sent.has(i)).length;
    if (group.sent.has(index)) return { submitted: true, waiting: unsent() };
    // Refuse an answer the terminal cannot take before holding it.
    if (Buffer.byteLength(answer, 'utf8') > LIVE_ANSWER_MAX_BYTES) {
      throw new HttpError(400, 'invalid', false, 'That answer is too long to type into the terminal (32 KB at most).');
    }
    planAnswer(group.ask.questions[index], answer);
    const each = eachOnItsOwn(group);
    group.answers.set(index, answer.trim());
    if (!each) {
      const waiting = group.ask.questions.filter((_, i) => !group.answers.has(i) && !group.sent.has(i)).length;
      if (waiting > 0) {
        group.target.emit('tiller/clarifyResolved', { id });
        return { submitted: false, waiting };
      }
    }
    const answers = group.ask.questions.map((_, i) => (each && i !== index ? undefined : group.answers.get(i)));
    try {
      await group.target.drive((io) => this.driver(group.target.kind, io, group.ask, answers));
    } catch (error) {
      group.answers.delete(index);
      // A card whose thread nothing watches any more may be long answered at the laptop.
      if (error instanceof HttpError && error.message === NOT_SHOWN && group.target.watched && !group.target.watched()) {
        this.retire(group);
        throw new HttpError(404, 'not_found', false, 'That question is gone.');
      }
      if (error instanceof HttpError) throw error;
      throw conflict(`The laptop terminal could not be reached to answer: ${(error as Error)?.message ?? error}`, true);
    }
    if (each) { group.answers.delete(index); group.sent.add(index); }
    else for (let i = 0; i < group.ask.questions.length; i++) { group.answers.delete(i); group.sent.add(i); }
    group.target.emit('tiller/clarifyResolved', { id });
    return { submitted: true, waiting: unsent() };
  }

  private retire(group: Group): void {
    if (this.groups.get(group.key) !== group) return;
    this.groups.delete(group.key);
    group.ids.forEach((id, index) => {
      this.entries.delete(id);
      // Answered and sent cards were resolved when they were answered.
      if (this.open(group, index)) group.target.emit('tiller/clarifyResolved', { id });
    });
  }

  private row(group: Group, index: number): LiveClarifyRow {
    const question = group.ask.questions[index];
    return {
      id: group.ids[index],
      threadId: group.target.threadId,
      question: question.question,
      choices: question.options.length ? question.options.map((option) => option.label) : null,
      multiSelect: question.multiSelect,
      header: question.header,
      options: question.options.map((option) => ({ label: option.label, description: option.description })),
    };
  }
}

/** The helm's one dock of live-terminal questions. */
export const liveQuestions = new LiveQuestionDock();

/**
 * What a live terminal is asked to read as the answer: the words, then one
 * line per attached photo with its absolute path on this machine (the agent
 * opens paths it is pointed at). The terminal's answer field keeps line feeds.
 */
export function liveAnswerText(answer: string, paths: readonly string[]): string {
  return [answer.trim(), ...paths.map((file) => `Attached photo (use your image/file reading tool to inspect): ${JSON.stringify(file)}`)]
    .filter(Boolean).join('\n');
}
