/** Drive the original Codex TUI, never a second transcript writer. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync, openSync, closeSync, fstatSync, readSync, statSync, watch as fsWatch, type FSWatcher, type Stats } from 'node:fs';
import { join } from 'node:path';
import { foldTerminalEchoRows, procStartFromStat } from './sessions.js';
import { liveTmuxSockets } from './tmuxSockets.js';
import { open } from 'node:fs/promises';
import { sessionTitlePrompts, type NamingContext } from './sessionNaming.js';
import { HttpError } from './httpError.js';
import { liveQuestions, parseCodexQuestions, type LiveAsk, type LiveTarget, type PaneIO } from './liveQuestions.js';
import { inlineMediaStore, localPathFromUri, unchangedImageFile } from './inlineMedia.js';
/** The terminal is gone (or is now somebody else's): to a client, an unknown thread. */
const terminalGone = () => new HttpError(404, 'not_found', false, 'That live Codex terminal has closed or changed owner.');
const exec = promisify(execFile);
/** `wrapper` is the launcher that owns the socket (agent-codex56 → codex56).
 * `clients` are the tmux clients attached to the pane's session; whether one
 * of them sits in a visible terminal decides headed vs detached upstream. */
type Pane = { id: string; socket: string; target: string; rootPid: number; rootStart: number; pid: number; start: number; title: string; cwd: string; tty: string;
  wrapper: string; clients: Array<{ pid: number; tty: string | null }> };
async function tmux(socket: string, args: string[], input?: string) {
  try {
    const pending = exec('tmux', ['-L', socket, ...args], { timeout: 3000, maxBuffer: 2 * 1024 * 1024 });
    if (input !== undefined) pending.child.stdin?.end(input);
    return (await pending).stdout;
  } catch (error) {
    // The server or pane went away between the owner check and this call (the
    // pane's process can outlive a kill-server by a few ms): that terminal is
    // gone, which is the same answer as an owner change — never a raw tmux error.
    const text = String((error as { stderr?: unknown; message?: unknown }).stderr ?? (error as Error).message ?? '');
    if (/no server running|can't find (?:pane|session|window)|no current target|server exited|no sessions/i.test(text)) {
      throw terminalGone();
    }
    throw error;
  }
}
export function terminalId(socket: string, target: string, pid: number, start: number): string {
  return 'terminal-' + Buffer.from(JSON.stringify([socket, target, pid, start])).toString('base64url');
}
/**
 * One inventory serves every caller for 1.5 s, as long as the set of live
 * tmux servers is unchanged (a killed server invalidates it at once, which
 * is what owner-replacement checks rely on). Every client polls this every
 * 2.5 s and each inventory is several tmux spawns.
 */
let panesMemo: { at: number; key: string; value: Promise<Pane[]> } | null = null;

export async function terminalPanes(): Promise<Pane[]> {
  const root = join(process.env.TMUX_TMPDIR || '/tmp', 'tmux-' + process.getuid!());
  // Dead socket files are skipped before any spawn (see tmuxSockets.ts).
  const sockets = liveTmuxSockets(root, s => /^agent-codex[a-z0-9-]*$/.test(s));
  if (!sockets.length) { panesMemo = null; return []; }
  const key = root + '\n' + sockets.slice().sort().join('\n');
  const now = Date.now();
  if (panesMemo && panesMemo.key === key && now - panesMemo.at < 1500) return panesMemo.value;
  const memo = { at: now, key, value: null as unknown as Promise<Pane[]> };
  memo.value = inventoryPanes(sockets).catch((err) => { if (panesMemo === memo) panesMemo = null; throw err; });
  panesMemo = memo;
  return memo.value;
}

/** Codex has no Claude registry entry. Follow its pane owners and attached
 * clients as well, so opening, closing or renaming a window updates the drawer. */
export function watchTerminalPanes(onChange: () => void, intervalMs = 2000): () => void {
  let previous: string | null = null;
  let stopped = false;
  let busy = false;
  const poll = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const panes = await terminalPanes();
      const signature = JSON.stringify(panes.map(p => [p.id, p.title, p.cwd,
        p.clients.map(c => [c.pid, c.tty]).sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
      if (!stopped && signature !== previous) {
        previous = signature;
        onChange();
      }
    } catch { /* Keep the last good inventory when discovery temporarily fails. */ }
    finally { busy = false; }
  };
  const timer = setInterval(() => void poll(), intervalMs);
  timer.unref();
  void poll();
  return () => { stopped = true; clearInterval(timer); };
}

/** Follow only Codex launchers on the pane's foreground tty. The Python
 * model-control wrapper stays alive while its native Codex child owns input. */
function codexOwner(pid: number, tty: string, depth = 0): { pid: number; start: number } | null {
  if (depth > 4) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    if (fields[0] === 'Z' || fields[2] !== fields[5] || readlinkSync(`/proc/${pid}/fd/0`) !== tty) return null;
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const executable = readlinkSync(`/proc/${pid}/exe`);
    const native = /\/codex(?: \(deleted\))?$/.test(executable);
    const node = /\/node(?: \(deleted\))?$/.test(executable);
    const launcher = node && /\/@openai\/codex\/bin\/codex\.js$/.test(argv[1] ?? '');
    const controls = /\/python[\d.]*(?: \(deleted\))?$/.test(executable)
      && /\/codex-model-controls\.py$/.test(argv[1] ?? '') && argv[2] === 'run';
    if (native) {
      const start = procStartFromStat(stat);
      return start ? { pid, start } : null;
    }
    if (!launcher && !controls) return null;
    const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean);
    const owners = children.map(child => codexOwner(Number(child), tty, depth + 1)).filter(owner => owner !== null);
    if (owners.length) return owners.length === 1 ? owners[0] : null;
    // Older Node CLIs (and transport fixtures) own the terminal themselves.
    const start = launcher ? procStartFromStat(stat) : null;
    return start ? { pid, start } : null;
  } catch { return null; }
}

async function inventoryPanes(sockets: string[]): Promise<Pane[]> {
  const groups = await Promise.all(sockets.map(async socket => {
    let raw: string;
    try { raw = await tmux(socket, ['list-panes', '-a', '-F', '#{pane_id}	#{pane_pid}	#{pane_current_command}	#{pane_current_path}	#{pane_tty}	#{session_name}']); }
    catch { return []; } // stale socket file, no server behind it
    // One list-clients per server, grouped by session: a pane is headed when
    // one of its session's clients sits in a visible terminal.
    const clients = new Map<string, Array<{ pid: number; tty: string | null }>>();
    try {
      for (const line of (await tmux(socket, ['list-clients', '-F', '#{client_pid}	#{client_tty}	#{client_session}'])).trim().split('\n')) {
        const [pidText, tty, session] = line.split('\t');
        const pid = Number(pidText);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !session) continue;
        (clients.get(session) ?? clients.set(session, []).get(session)!).push({ pid, tty: tty?.startsWith('/dev/') ? tty : null });
      }
    } catch { /* no clients is the detached case, not an error */ }
    const wrapper = socket.replace(/^agent-/, '');
    return raw.trim().split('\n').flatMap(line => {
      const [target, pidText, _command, cwd, tty, title] = line.split('\t');
      // A closed agent can leave a shell in the pane: never inject there.
      const rootPid = Number(pidText);
      // Per pane, not per socket: a dead pane (remain-on-exit, pid gone from
      // /proc) throws here, and it must hide only itself — not the headed
      // agents sharing its server.
      try {
        if (!/^%\d+$/.test(target) || !tty?.startsWith('/dev/pts/')) return [];
        const rootStart = procStartFromStat(readFileSync(`/proc/${rootPid}/stat`, 'utf8'));
        const owner = codexOwner(rootPid, tty);
        if (!rootStart || !owner) return [];
        const { pid, start } = owner;
        return [{ id: terminalId(socket, target, pid, start), socket, target, rootPid, rootStart, pid, start, title, cwd, tty, wrapper, clients: clients.get(title) ?? [] }];
      } catch { return []; }
    });
  }));
  return groups.flat();
}
async function resolve(id: string): Promise<Pane> {
  const pane = (await terminalPanes()).find(p => p.id === id);
  if (!pane || !paneAlive(pane)) throw terminalGone();
  return pane;
}

/** The id binds pid + process start; a memoised inventory is only trusted while that process is still it. */
function paneAlive(pane: Pane): boolean {
  try {
    if (procStartFromStat(readFileSync(`/proc/${pane.rootPid}/stat`, 'utf8')) !== pane.rootStart) return false;
    const owner = codexOwner(pane.rootPid, pane.tty);
    return owner?.pid === pane.pid && owner.start === pane.start;
  } catch { return false; }
}
export const terminalCapability = { available: true, kind: 'tmux', label: 'Live Codex terminal', takeover: null };

type Rollout = { path: string; id: string };
const rolloutHeaders = new Map<string, { identity: string; value: Rollout | null }>();

function primaryRollout(file: string): Rollout | null {
  const descriptor = openSync(file, 'r');
  try {
    const stat = fstatSync(descriptor);
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    const cached = rolloutHeaders.get(file);
    if (cached?.identity === identity) return cached.value;
    const chunks: Buffer[] = [];
    let position = 0;
    let complete = false;
    while (position < 1024 * 1024) {
      const bytes = Buffer.alloc(64 * 1024);
      const count = readSync(descriptor, bytes, 0, bytes.length, position);
      if (!count) break;
      const newline = bytes.subarray(0, count).indexOf(10);
      chunks.push(bytes.subarray(0, newline < 0 ? count : newline));
      position += count;
      if (newline >= 0) { complete = true; break; }
    }
    if (!complete) return null;
    const row = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const metadata = row.type === 'session_meta' ? row.payload : null;
    const source = metadata?.source;
    const isSubagent = source === 'subagent' || (source && typeof source === 'object' && 'subagent' in source)
      || metadata?.parent_thread_id;
    const value = !isSubagent && typeof metadata?.id === 'string' ? { path: file, id: metadata.id } : null;
    rolloutHeaders.set(file, { identity, value });
    if (rolloutHeaders.size > 256) rolloutHeaders.delete(rolloutHeaders.keys().next().value!);
    return value;
  } finally { closeSync(descriptor); }
}

function liveRollout(pid: number, depth = 0): Rollout | null {
  if (depth > 4) return null;
  try {
    const candidates = new Map<string, Rollout>();
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (/\/sessions\/.*\/rollout-[^/]+\.jsonl$/.test(target)) {
          const rollout = primaryRollout(target);
          if (rollout) candidates.set(rollout.path, rollout);
        }
      } catch { /* fd closed between lookup and read */ }
    }
    if (candidates.size) return candidates.size === 1 ? candidates.values().next().value! : null;
    for (const child of readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean)) {
      const argv = readFileSync(`/proc/${child}/cmdline`, 'utf8').split('\0');
      if (!argv.some(arg => /\/(?:@openai\/codex\/bin\/codex\.js|codex)$/.test(arg))) continue;
      const rollout = liveRollout(Number(child), depth + 1);
      if (rollout) candidates.set(rollout.path, rollout);
    }
    return candidates.size === 1 ? candidates.values().next().value! : null;
  } catch { /* process exited */ }
  return null;
}

/** Display caps for live-rollout items. The phone lays these out on its main
 * thread; one 4.5 MB base64 image stringified into a single line ANR'd the
 * native client eight times in one morning (2026-09-18). */
export const ROLLOUT_COMMAND_CAP = 4 * 1024;
export const ROLLOUT_OUTPUT_CAP = 32 * 1024;

/** Head + tail with an explicit omission marker; never a silent cut. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  const omitted = text.length - head - tail;
  return text.slice(0, head) + `\n⋯ ${omitted.toLocaleString('en-US')} characters omitted ⋯\n` + text.slice(text.length - tail);
}

function unescapeJs(text: string): string {
  return text.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_m, esc: string) => {
    switch (esc[0]) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case '0': return '\0';
      case 'u': return String.fromCharCode(parseInt(esc.slice(1), 16));
      case 'x': return String.fromCharCode(parseInt(esc.slice(1), 16));
      default: return esc; // \' \" \\ and any other escaped char stand for themselves
    }
  });
}

function commandField(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length && value.every((a) => typeof a === 'string')) return value.join(' ');
  return null;
}

/** Codex's unified `exec` tool wraps the shell command in a JS snippet
 * (`text(await tools.exec_command({cmd:"…",workdir:"…"}))`); show the command,
 * not the wrapper. Plain JSON `{cmd|command}` arguments are unwrapped too. */
export function rolloutCommand(name: unknown, args: unknown): string {
  const raw = typeof args === 'string' ? args : args == null ? '' : JSON.stringify(args);
  const literal = /\bcmd\s*:\s*("(?:[^"\\]|\\.)*")/.exec(raw);
  if (literal) {
    try { return capText(JSON.parse(literal[1]), ROLLOUT_COMMAND_CAP); } catch { /* not a JSON string literal */ }
  }
  // The model often writes the JS literal with single quotes; undo the escapes JS would.
  const single = /\bcmd\s*:\s*'((?:[^'\\]|\\.)*)'/.exec(raw);
  if (single) return capText(unescapeJs(single[1]), ROLLOUT_COMMAND_CAP);
  let parsed: unknown = args;
  if (typeof args === 'string') { try { parsed = JSON.parse(args); } catch { parsed = null; } }
  if (parsed && typeof parsed === 'object') {
    const cmd = commandField((parsed as any).cmd) ?? commandField((parsed as any).command);
    if (cmd) return capText(cmd, ROLLOUT_COMMAND_CAP);
  }
  return capText(`${String(name ?? '')} ${raw}`.trim(), ROLLOUT_COMMAND_CAP);
}

/** The exec tool's output block is a JSON envelope around the real output. */
function unwrapExecEnvelope(text: string): string {
  if (!text.startsWith('{') || !text.includes('"output"')) return text;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.output === 'string') {
      const exit = typeof parsed.exit_code === 'number' && parsed.exit_code !== 0 ? `\n[exit ${parsed.exit_code}]` : '';
      return parsed.output + exit;
    }
  } catch { /* plain text that happens to start with a brace */ }
  return text;
}

/** Tool output arrives as text or as content blocks. Text blocks are joined,
 * images become a marker (never inline base64), and the result is capped. */
export function rolloutOutput(output: unknown): string {
  const parts: string[] = [];
  for (const block of Array.isArray(output) ? output : [output]) {
    if (typeof block === 'string') { parts.push(unwrapExecEnvelope(block)); continue; }
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (typeof b.text === 'string') { parts.push(unwrapExecEnvelope(b.text)); continue; }
    if (typeof b.type === 'string' && /image/i.test(b.type)) { parts.push('[image]'); continue; }
    if (typeof b.output === 'string') { parts.push(unwrapExecEnvelope(b.output)); continue; }
    parts.push(capText(JSON.stringify(b), 2048));
  }
  return capText(parts.filter(Boolean).join('\n'), ROLLOUT_OUTPUT_CAP);
}

/**
 * Codex wraps every image in a user message in a tag carrying the file it came
 * from: `<image name=[Image #1] path="/tmp/codex-clipboard-x.png">`, the
 * image's data URL, then `</image>`. The tags are plumbing, not words; the
 * image is shown — from its file while that is unchanged, else from the bytes.
 */
const IMAGE_OPEN = /<image\b((?:[^>"]|"[^"]*")*)>/g;
const IMAGE_CLOSE = /<\/image>/g;
export function rolloutUserContent(content: any[], at: number | null): any[] {
  const texts: string[] = [];
  const sources: string[] = [];
  const urls: string[] = [];
  for (const part of Array.isArray(content) ? content : []) {
    if (part?.type === 'input_text' && typeof part.text === 'string') {
      const text = part.text.replace(IMAGE_OPEN, (_tag: string, attrs: string) => {
        const source = /\bpath="([^"]+)"/.exec(attrs)?.[1];
        if (source) sources.push(localPathFromUri(source));
        return '';
      }).replace(IMAGE_CLOSE, '');
      if (text.trim()) texts.push(text);
    } else if (part?.type === 'input_image' && typeof part.image_url === 'string') {
      urls.push(part.image_url);
    }
  }
  const images: any[] = [];
  for (let index = 0; index < Math.max(sources.length, urls.length) && images.length < 8; index++) {
    const source = sources[index];
    const url = urls[index];
    const name = source ? source.slice(source.lastIndexOf('/') + 1) : `pasted-image-${index + 1}`;
    const where = (source && unchangedImageFile(source, at) ? source : null)
      ?? (url ? inlineMediaStore().rememberDataUrl(url, name) : null)
      ?? (source && unchangedImageFile(source, null) ? source : null);
    if (where && !images.some((image) => image.path === where)) images.push({ type: 'localImage', path: where });
  }
  const text = texts.join('\n').trim();
  return [...(text ? [{ type: 'text', text }] : []), ...images];
}

type RolloutEvent = { method: string; params: any };

/** Stateful parser: a tool result may arrive in a later filesystem append than its call. */
export class RolloutParser {
  turns: any[] = [];
  private active: any;
  private calls = new Map<string, { item: any; turn: any }>();
  private itemAt = new Map<string, number>();
  /** When each user row was written: a terminal echo folds only into a row its paste could have made. */
  private itemTime = new Map<string, number>();
  private turnAt = new Map<string, number>();
  /** Questions the agent waits on (request_user_input[_async]), by call id, for the clarify dock. */
  private asks = new Map<string, LiveAsk & { done: number[] }>();

  /** The calls still open: a sync one until its output, an async one until every question is answered or the turn ends. */
  pendingAsks(): LiveAsk[] {
    return [...this.asks.values()].map((ask) => ({ ...ask, done: [...ask.done] }));
  }

  /** `<send_user_message_question_reply>[{answer, question, questionItemId: "[tool, call id, index]"}]</…>` (0.163.0). */
  private noteReplies(content: any[]): void {
    for (const part of content) {
      const reply = /<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>/.exec(typeof part?.text === 'string' ? part.text : '');
      if (!reply) continue;
      let answers: unknown;
      try { answers = JSON.parse(reply[1]); } catch { continue; }
      for (const answer of Array.isArray(answers) ? answers as any[] : []) {
        let ref: unknown = null;
        try { ref = typeof answer?.questionItemId === 'string' ? JSON.parse(answer.questionItemId) : null; } catch { /* matched by text below */ }
        const [, callId, at] = Array.isArray(ref) ? ref : [];
        for (const ask of this.asks.values()) {
          const index = ask.id === callId && Number.isInteger(at) ? at as number
            : callId === undefined ? ask.questions.findIndex((question) => question.question === answer?.question) : -1;
          if (index < 0 || index >= ask.questions.length || ask.done.includes(index)) continue;
          ask.done.push(index);
          if (ask.done.length >= ask.questions.length) this.asks.delete(ask.id);
        }
      }
    }
  }

  append(raw: string, offset = 0, prefix = 'rollout'): RolloutEvent[] {
    const events: RolloutEvent[] = [];
    const ensure = () => {
      if (!this.active) {
        this.active = { id: `${prefix}-tail-${offset}`, status: 'inProgress', items: [] };
        this.turns.push(this.active);
      }
      return this.active;
    };
    const itemEvent = (item: any, turn: any, at: number, method = 'item/completed') => {
      this.itemAt.set(item.id, at);
      this.turnAt.set(turn.id, at);
      events.push({ method, params: { turnId: turn.id, item: { ...item } } });
    };
    for (const line of raw.split('\n')) {
      const at = offset;
      const itemId = `${prefix}-${at}`;
      offset += Buffer.byteLength(line) + 1;
      let row: any; try { row = JSON.parse(line); } catch { continue; }
      const p = row.payload;
      if (row.type === 'event_msg' && p?.type === 'task_started') {
        this.asks.clear(); // questions belong to the turn that asked them, and a new one means that turn is over
        this.active = { id: p.turn_id ?? row.timestamp ?? itemId, status: 'inProgress', items: [] };
        this.turns.push(this.active);
        this.turnAt.set(this.active.id, at);
      } else if (row.type === 'event_msg' && ['task_complete', 'turn_aborted', 'task_failed'].includes(p?.type)) {
        // A turn's end takes its questions off the screen (an async one is only answerable while it runs).
        this.asks.clear();
        const turn = this.active;
        if (turn) {
          turn.status = p.type === 'turn_aborted' ? 'interrupted' : p.type === 'task_failed' ? 'failed' : 'completed';
          this.turnAt.set(turn.id, at);
          events.push({ method: 'turn/completed', params: { turn: { id: turn.id, status: turn.status } } });
          this.active = undefined;
        }
      } else if (row.type === 'response_item' && p?.type === 'message' && p.role === 'user') {
        if (this.asks.size && Array.isArray(p.content)) this.noteReplies(p.content);
        const content = rolloutUserContent(p.content ?? [], typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : null);
        if (!content.length) continue;
        const turn = ensure();
        const item = { id: p.id ?? itemId, type: 'userMessage', content };
        const writtenAt = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : Number.NaN;
        if (Number.isFinite(writtenAt)) this.itemTime.set(item.id, writtenAt);
        turn.items.push(item);
        itemEvent(item, turn, at);
      } else if (row.type === 'response_item' && p?.type === 'message' && p.role === 'assistant') {
        const text = (p.content ?? []).filter((c: any) => ['input_text', 'output_text'].includes(c.type)).map((c: any) => c.text).join('\n');
        if (!text) continue;
        const turn = ensure();
        const item = { id: p.id ?? itemId, type: 'agentMessage', text };
        turn.items.push(item);
        itemEvent(item, turn, at);
      } else if (row.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'ImageView' && typeof p.item.path === 'string') {
        // What `view_image` showed the model (code-mode exec included): the
        // tool row reads `[image]`; this row is the picture itself.
        const path = localPathFromUri(p.item.path);
        if (!path.startsWith('/')) continue;
        const turn = ensure();
        const item = { id: itemId, type: 'imageView', path };
        turn.items.push(item);
        itemEvent(item, turn, at);
      } else if (row.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(p?.type)) {
        const turn = ensure();
        const item = { id: p.call_id ?? p.id ?? itemId, type: 'commandExecution', command: rolloutCommand(p.name, p.arguments ?? p.input), status: 'inProgress', aggregatedOutput: '' };
        turn.items.push(item);
        this.calls.set(p.call_id ?? item.id, { item, turn });
        itemEvent(item, turn, at, 'item/started');
        const asking = /(?:^|\.)(request_user_input(?:_async)?)$/.exec(p.name ?? '')?.[1];
        if (asking) {
          const questions = parseCodexQuestions(p.arguments ?? p.input);
          const callId = String(p.call_id ?? item.id);
          if (questions) this.asks.set(callId, { id: callId, questions, mode: asking.endsWith('_async') ? 'async' : 'sync', done: [] });
          // One the dock cannot render still needs the human: the push says so.
          else events.push({ method: 'tiller/inputRequested', params: { id: item.id } });
        }
      } else if (row.type === 'response_item' && ['function_call_output', 'custom_tool_call_output'].includes(p?.type)) {
        // A sync call's output is its answer; an async call answers `{"accepted":true}` at once and anything else means it was refused.
        const asked = this.asks.get(p.call_id);
        if (asked && (asked.mode === 'sync' || !/"accepted"\s*:\s*true/.test(typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '')))) this.asks.delete(p.call_id);
        const call = this.calls.get(p.call_id);
        if (call) {
          call.item.aggregatedOutput = rolloutOutput(p.output);
          call.item.status = 'completed';
          itemEvent(call.item, call.turn, at);
          this.calls.delete(p.call_id);
        }
      }
    }
    // Keep a scrollable tail without letting a days-long watch grow without bound.
    while (this.turns.length > 200) {
      const removed = this.turns.shift();
      this.turnAt.delete(removed.id);
      for (const item of removed.items) { this.itemAt.delete(item.id); this.itemTime.delete(item.id); this.calls.delete(item.id); }
    }
    let itemCount = this.turns.reduce((count, turn) => count + turn.items.length, 0);
    for (const turn of this.turns) {
      while (itemCount > 1200 && turn.items.length) {
        const item = turn.items.shift();
        this.itemAt.delete(item.id); this.itemTime.delete(item.id); this.calls.delete(item.id); itemCount--;
      }
      if (itemCount <= 1200) break;
    }
    return events;
  }

  get busy(): boolean { return this.active?.status === 'inProgress'; }

  /** When a user row was written (rollout timestamp), if known. */
  timeOf(itemId: string): number | null { return this.itemTime.get(itemId) ?? null; }

  snapshot(sinceOffset?: number): any[] {
    return this.turns.filter(turn => (turn.items.length || turn.status !== 'inProgress') &&
      (sinceOffset === undefined || (this.turnAt.get(turn.id) ?? -1) >= sinceOffset)).map(turn => ({ ...turn,
        items: turn.items.filter((item: any) => sinceOffset === undefined || (this.itemAt.get(item.id) ?? -1) >= sinceOffset)
          .map((item: any) => ({ ...item })),
      }));
  }
}

export function rolloutTurns(raw: string, offset = 0, prefix = 'rollout') {
  const parser = new RolloutParser();
  parser.append(raw, offset, prefix);
  return parser.snapshot();
}

/** Cheap liveness for pollers: the rollout's size/mtime change when the
 * conversation does, so a client can skip the full `thread/resume` otherwise. */
function rolloutMarker(rollout: Rollout, stat: Stats) {
  return { rolloutId: rollout.id, rolloutSize: stat.size, rolloutMtime: Math.floor(stat.mtimeMs),
    rolloutVersion: `${rollout.id}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` };
}

export async function terminalStatus(id: string): Promise<{ rolloutId?: string; rolloutSize?: number; rolloutMtime?: number; rolloutVersion?: string }> {
  const pane = await resolve(id);
  const rollout = liveRollout(pane.pid);
  if (!rollout) {
    const text = await tmux(pane.socket, ['capture-pane', '-p', '-t', pane.target, '-S', '-200']);
    return { rolloutVersion: 'screen:' + createHash('sha256').update(text).digest('hex') };
  }
  try {
    return rolloutMarker(rollout, statSync(rollout.path));
  } catch { return {}; }
}

export async function terminalNamingContext(id: string): Promise<NamingContext | null> {
  const pane = await resolve(id);
  const rollout = liveRollout(pane.pid);
  if (!rollout) return null;
  const file = await open(rollout.path, 'r');
  let prompts: string[];
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - 2 * 1024 * 1024);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const raw = buffer.subarray(0, bytesRead).toString('utf8');
    const firstNewline = raw.indexOf('\n');
    prompts = sessionTitlePrompts(start ? firstNewline < 0 ? '' : raw.slice(firstNewline + 1) : raw);
    if (!prompts.length && start > 0) {
      const head = Buffer.alloc(Math.min(size, 262_144));
      const read = await file.read(head, 0, head.length, 0);
      prompts = sessionTitlePrompts(head.subarray(0, read.bytesRead).toString('utf8'));
    }
  } finally { await file.close(); }
  await resolve(id);
  if (liveRollout(pane.pid)?.id !== rollout.id) return null;
  return { identity: rollout.id, project: pane.cwd, prompts };
}

type TerminalReadOptions = { background?: boolean; sinceVersion?: string; emit?: (method: string, params: any) => void };
type RolloutTail = {
  id: string; pane: Pane; rollout: Rollout; identity: string; background: boolean; parser: RolloutParser;
  offset: number; remainder: Buffer; start: number; marker: ReturnType<typeof rolloutMarker>;
  versions: Map<string, number>; pending: Promise<void> | null; touchedAt: number;
  emit?: TerminalReadOptions['emit']; watcher: FSWatcher | null;
  timer: ReturnType<typeof setTimeout> | null; interval: ReturnType<typeof setInterval> | null;
};
const rolloutTails = new Map<string, RolloutTail>();
const tailLoads = new Map<string, Promise<RolloutTail>>();
const ROLLOUT_READ_BYTES = 8 * 1024 * 1024;
const tailIdentity = (info: Stats) => `${info.dev}:${info.ino}`;

/** Cheap activity ordering for automatic notification watches. */
export function terminalActivity(pane: Pane): { busy: boolean; at: number } {
  const tail = rolloutTails.get(pane.id);
  if (tail) return { busy: tail.parser.busy, at: tail.marker.rolloutMtime / 1000 };
  const rollout = liveRollout(pane.pid);
  try { return { busy: false, at: rollout ? statSync(rollout.path).mtimeMs / 1000 : 0 }; }
  catch { return { busy: false, at: 0 }; }
}

const backgroundTailQueue = new Map<string, NonNullable<TerminalReadOptions['emit']>>();
let backgroundTailLoads = 0;
let backgroundTailIds: ReadonlySet<string> | null = null;

export function retainTerminalBackgroundWatches(ids: ReadonlySet<string>): void {
  backgroundTailIds = ids;
  for (const id of backgroundTailQueue.keys()) if (!ids.has(id)) backgroundTailQueue.delete(id);
  for (const tail of rolloutTails.values()) {
    if (tail.background && !ids.has(tail.id)) stopTerminalWatch(tail.id);
  }
}

/** Inventory discovery never hydrates more than two newly visible rollouts at once. */
export function watchTerminalSession(id: string, emit: NonNullable<TerminalReadOptions['emit']>): void {
  if (backgroundTailIds && !backgroundTailIds.has(id)) return;
  if (rolloutTails.get(id)?.interval || backgroundTailQueue.has(id) || tailLoads.has(id)) return;
  if (backgroundTailQueue.size >= 8) return;
  backgroundTailQueue.set(id, emit);
  const drain = () => {
    while (backgroundTailLoads < 2 && backgroundTailQueue.size) {
      const [nextId, sink] = backgroundTailQueue.entries().next().value!;
      backgroundTailQueue.delete(nextId);
      backgroundTailLoads++;
      void terminalThread(nextId, { emit: sink, background: true }).catch(() => {}).finally(() => {
        backgroundTailLoads--; drain();
      });
    }
  };
  drain();
}

export function stopTerminalWatch(id: string): void {
  const tail = rolloutTails.get(id);
  if (!tail) return;
  tail.watcher?.close();
  if (tail.timer) clearTimeout(tail.timer);
  if (tail.interval) clearInterval(tail.interval);
  rolloutTails.delete(id);
}

function armTerminalWatch(tail: RolloutTail): void {
  if (tail.interval) return;
  const refresh = async () => {
    if (rolloutTails.get(tail.id) !== tail) return;
    if (!paneAlive(tail.pane) || liveRollout(tail.pane.pid)?.id !== tail.rollout.id) {
      liveQuestions.drop(tail.id); // that terminal (or its conversation) is gone: nothing waits there
      stopTerminalWatch(tail.id);
      return;
    }
    if (Date.now() - tail.touchedAt > 2 * 60 * 60_000) { stopTerminalWatch(tail.id); return; }
    try { await refreshRollout(tail); } catch { stopTerminalWatch(tail.id); }
  };
  try {
    tail.watcher = fsWatch(tail.rollout.path, { persistent: false }, () => {
      if (tail.timer) return;
      tail.timer = setTimeout(() => { tail.timer = null; void refresh(); }, 40);
      tail.timer.unref();
    });
    tail.watcher.on('error', () => { tail.watcher?.close(); tail.watcher = null; });
  } catch { /* the periodic liveness/read check remains */ }
  tail.interval = setInterval(() => void refresh(), 5000);
  tail.interval.unref();
  // Watch leases follow opened threads, at most eight active filesystem tails.
  const watched = [...rolloutTails.values()].filter(value => value.interval).sort((a, b) => a.touchedAt - b.touchedAt);
  while (watched.length > 8) {
    const index = watched.findIndex(value => value.background);
    stopTerminalWatch(watched.splice(index >= 0 ? index : 0, 1)[0].id);
  }
}

/** The clarify dock follows the questions this tail's Codex is waiting on (watched tails only: they also see the answers). */
function syncTerminalAsks(tail: RolloutTail): void {
  if (!tail.emit || !tail.interval || rolloutTails.get(tail.id) !== tail) return;
  liveQuestions.sync(codexQuestionTarget(tail, tail.emit), tail.parser.pendingAsks());
}

function codexQuestionTarget(tail: RolloutTail, emit: NonNullable<TerminalReadOptions['emit']>): LiveTarget {
  const { id } = tail;
  return {
    threadId: id,
    kind: 'codex',
    emit,
    // Same chain and pane checks as a send: identity, liveness, not in copy mode.
    drive: <T>(operation: (io: PaneIO) => Promise<T>) => serialWrite(id, async () => operation(codexPaneIO(await writablePane(id)))) as Promise<T>,
    watched: () => Boolean(rolloutTails.get(id)?.interval),
  };
}

/** One Codex pane as the question driver reads and types it. */
function codexPaneIO(pane: Pane): PaneIO {
  return {
    capture: () => tmux(pane.socket, ['capture-pane', '-p', '-t', pane.target]),
    key: async (key) => { await tmux(pane.socket, ['send-keys', '-t', pane.target, key]); },
    paste: async (text) => {
      const buffer = `tiller-ask-${randomUUID()}`;
      try {
        await tmux(pane.socket, ['load-buffer', '-b', buffer, '-'], text);
        // -r: line feeds stay line feeds (a multi-line answer arrives as written, measured on 0.163.0).
        await tmux(pane.socket, ['paste-buffer', '-b', buffer, '-p', '-r', '-d', '-t', pane.target]);
      } finally { await tmux(pane.socket, ['delete-buffer', '-b', buffer]).catch(() => {}); }
    },
    inCopyMode: async () => (await tmux(pane.socket, ['display-message', '-p', '-t', pane.target, '#{pane_in_mode}'])).trim() === '1',
  };
}

async function refreshRollout(tail: RolloutTail, initial = false): Promise<void> {
  if (tail.pending) return tail.pending;
  const run = (async () => {
    const file = await open(tail.rollout.path, 'r');
    try {
      const info = await file.stat();
      const reset = tail.identity !== tailIdentity(info) || info.size < tail.offset;
      if (reset || initial) {
        tail.parser = new RolloutParser(); tail.remainder = Buffer.alloc(0); tail.versions.clear();
        tail.identity = tailIdentity(info);
        tail.start = Math.max(0, info.size - ROLLOUT_READ_BYTES);
        tail.offset = tail.start;
      }
      let skipFirstLine = (initial || reset) && tail.start > 0;
      while (tail.offset < info.size) {
        const bytes = Buffer.alloc(Math.min(ROLLOUT_READ_BYTES, info.size - tail.offset));
        const { bytesRead } = await file.read(bytes, 0, bytes.length, tail.offset);
        if (!bytesRead) break;
        let at = tail.offset - tail.remainder.length;
        let chunk = Buffer.concat([tail.remainder, bytes.subarray(0, bytesRead)]);
        tail.offset += bytesRead;
        if (skipFirstLine) {
          const newline = chunk.indexOf(10);
          if (newline < 0) { tail.remainder = chunk; continue; }
          at += newline + 1; chunk = chunk.subarray(newline + 1); tail.start = at;
          skipFirstLine = false;
        }
        const end = chunk.lastIndexOf(10) + 1;
        tail.remainder = Buffer.from(chunk.subarray(end));
        const events = tail.parser.append(chunk.subarray(0, end).toString('utf8'), at, tail.rollout.id);
        if (!initial && !reset && rolloutTails.get(tail.id) === tail && paneAlive(tail.pane)) {
          if (events.length) tail.touchedAt = Date.now();
          for (const event of events) {
            // The row a Tiller write became arrives as that write's echo, not as a second message.
            foldTerminalEchoRows(tail.id, [event.params?.item], (itemId) => tail.parser.timeOf(itemId));
            tail.emit?.(event.method, { threadId: tail.id, ...event.params });
          }
        }
      }
      tail.marker = rolloutMarker(tail.rollout, info);
      tail.versions.set(tail.marker.rolloutVersion, tail.offset - tail.remainder.length);
      while (tail.versions.size > 64) tail.versions.delete(tail.versions.keys().next().value!);
      if (!initial) syncTerminalAsks(tail);
    } finally { await file.close(); }
  })().finally(() => { if (tail.pending === run) tail.pending = null; });
  tail.pending = run;
  return run;
}

async function loadRolloutTail(id: string, pane: Pane, rollout: Rollout): Promise<RolloutTail> {
  const existing = rolloutTails.get(id);
  if (existing?.rollout.id === rollout.id && existing.rollout.path === rollout.path) return existing;
  const loading = tailLoads.get(id);
  if (loading) { await loading; return loadRolloutTail(id, pane, rollout); }
  stopTerminalWatch(id);
  const tail = { id, pane, rollout, identity: '', background: true, parser: new RolloutParser(), offset: 0, remainder: Buffer.alloc(0), start: 0,
    marker: null as unknown as ReturnType<typeof rolloutMarker>, versions: new Map<string, number>(), pending: null,
    touchedAt: Date.now(), watcher: null, timer: null, interval: null } satisfies RolloutTail;
  const load = refreshRollout(tail, true).then(() => {
    rolloutTails.set(id, tail);
    if (rolloutTails.size > 16) {
      const oldest = [...rolloutTails.values()].sort((a, b) => a.touchedAt - b.touchedAt)[0];
      if (oldest) stopTerminalWatch(oldest.id);
    }
    return tail;
  }).finally(() => { if (tailLoads.get(id) === load) tailLoads.delete(id); });
  tailLoads.set(id, load);
  return load;
}

export async function terminalThread(id: string, options: TerminalReadOptions = {}) {
  const pane = await resolve(id);
  const rollout = liveRollout(pane.pid);
  if (!rollout) { stopTerminalWatch(id); return readPaneText(id, pane); }
  const tail = await loadRolloutTail(id, pane, rollout);
  if (!options.background) { tail.touchedAt = Date.now(); tail.background = false; }
  // Arm before catching up: appends between hydration and watch registration remain readable.
  if (options.emit && (!options.background || !backgroundTailIds || backgroundTailIds.has(id))) {
    tail.emit = options.emit; armTerminalWatch(tail);
  }
  await refreshRollout(tail);
  await resolve(id);
  const sinceOffset = options.sinceVersion ? tail.versions.get(options.sinceVersion) : undefined;
  const turns = tail.parser.snapshot(sinceOffset);
  // Rows Tiller wrote carry their echo's id and client id: clients match them without guessing by text.
  foldTerminalEchoRows(id, turns.flatMap((turn: any) => turn.items), (itemId) => tail.parser.timeOf(itemId), true);
  return { id, title: pane.title, cwd: pane.cwd, readOnly: true, terminal: terminalCapability,
    routeLabel: 'Live Codex · ' + pane.title, model: null, provider: 'terminal', turns,
    ...tail.marker, ...(sinceOffset !== undefined ? { delta: true } : {}),
    historyTruncated: tail.start > 0, transcriptSource: 'live-rollout', observedAt: Date.now() };
}

async function readPaneText(id: string, pane: Pane) {
  const text = await tmux(pane.socket, ['capture-pane', '-p', '-t', pane.target, '-S', '-200']);
  return { id, title: pane.title, cwd: pane.cwd, readOnly: true, terminal: terminalCapability,
    routeLabel: 'Live Codex · ' + pane.title, model: null, provider: 'terminal',
    turns: [{ id: id + '-screen', status: 'completed', items: [{ id: id + '-screen', type: 'agentMessage', text: 'Terminal screen only — conversation log unavailable.\n\n' + text }] }] };
}
const writes = new Map<string, Promise<unknown>>();
const deliveries = new Map<string, { text: string; steer: boolean; at: number; promise: Promise<unknown> }>();
type TerminalWrite = { clientId?: string; steer?: boolean };
const wait = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));

function serialWrite(id: string, operation: () => Promise<unknown>): Promise<unknown> {
  const pending = (writes.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
  writes.set(id, pending);
  void pending.finally(() => { if (writes.get(id) === pending) writes.delete(id); }).catch(() => {});
  return pending;
}

async function writablePane(id: string): Promise<Pane> {
  const pane = await resolve(id);
  const current = (await tmux(pane.socket, ['display-message', '-p', '-t', pane.target,
    '#{pane_pid}\t#{pane_tty}\t#{pane_current_command}\t#{pane_dead}\t#{pane_in_mode}'])).trim().split('\t');
  if (Number(current[0]) !== pane.rootPid || current[1] !== pane.tty
    || current[3] !== '0' || !paneAlive(pane)) throw terminalGone();
  if (current[4] !== '0') throw new HttpError(409, 'conflict', false, 'Exit tmux copy mode on the laptop before sending to this terminal. No message was sent.');
  return pane;
}

export function codexDraftPresent(screen: string): boolean {
  const escape = /\x1b\[[0-?]*[ -/]*[@-~]/g;
  const lines = screen.split('\n');
  const prompt = lines.findLastIndex(line => /^\s*›(?:\s|$)/.test(line.replace(escape, '')));
  if (prompt < 0) return false;
  let rest = lines[prompt].slice(lines[prompt].indexOf('›') + 1);
  if (!rest.replace(escape, '').trim()) return !!lines[prompt + 1]?.replace(escape, '').trim();
  let dim = false;
  while (rest) {
    const control = rest.match(/^\x1b\[([\d;]*)m/);
    if (control) {
      for (const code of control[1].split(';').map(Number)) {
        if (code === 0 || code === 22) dim = false;
        if (code === 2) dim = true;
      }
      rest = rest.slice(control[0].length);
    } else if (/^\s/.test(rest)) rest = rest.slice(1);
    else return !dim;
  }
  return false;
}

async function ensureNoDraft(pane: Pane): Promise<void> {
  const screen = await tmux(pane.socket, ['capture-pane', '-p', '-e', '-J', '-t', pane.target]);
  if (codexDraftPresent(screen)) throw new HttpError(409, 'conflict', false, 'The laptop Codex has an unsent draft. Send or clear it there first; Tiller left it untouched.');
}

async function stopAndWait(id: string): Promise<void> {
  const pane = await writablePane(id);
  await tmux(pane.socket, ['send-keys', '-t', pane.target, 'Escape']);
  await wait(400);
  const deadline = Date.now() + 3000;
  while (liveRollout(pane.pid)) {
    const thread = await terminalThread(id);
    if (thread.turns.at(-1)?.status !== 'inProgress') break;
    if (Date.now() >= deadline) throw new HttpError(409, 'busy', true, 'Codex has not stopped yet. The replacement message was not sent; try again once it is idle.');
    await wait(100);
  }
}

export function terminalSend(id: string, text: string, options: TerminalWrite = {}): Promise<unknown> {
  text = text.replace(/\r\n?/g, '\n');
  if (!text.trim() || Buffer.byteLength(text) > 32768 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) {
    return Promise.reject(new HttpError(400, 'invalid', false, 'Send plain text, up to 32 KiB, to the live terminal.'));
  }
  const key = options.clientId ? `${id}\0${options.clientId}` : null;
  const now = Date.now();
  for (const [deliveryId, entry] of deliveries) if (now - entry.at > 300_000) deliveries.delete(deliveryId);
  const previous = key ? deliveries.get(key) : null;
  if (previous) {
    if (previous.text !== text || previous.steer !== !!options.steer) return Promise.reject(new HttpError(409, 'conflict', false, 'This message ID was already used for different terminal input.'));
    return previous.promise;
  }
  let pasted = false;
  const promise = serialWrite(id, async () => {
    await ensureNoDraft(await writablePane(id));
    if (options.steer) await stopAndWait(id);
    const pane = await writablePane(id);
    const buffer = `tiller-codex-${randomUUID()}`;
    try {
      await tmux(pane.socket, ['load-buffer', '-b', buffer, '-'], text);
      await writablePane(id);
      await ensureNoDraft(pane);
      pasted = true;
      await tmux(pane.socket, ['paste-buffer', '-b', buffer, '-p', '-r', '-d', '-t', pane.target]);
      await wait(100);
      await writablePane(id);
      await tmux(pane.socket, ['send-keys', '-t', pane.target, 'Enter']);
    } finally { await tmux(pane.socket, ['delete-buffer', '-b', buffer]).catch(() => {}); }
    return { terminal: terminalCapability, delivery: 'submitted', ...(options.steer ? { steered: true } : {}) };
  });
  if (key) {
    deliveries.set(key, { text, steer: !!options.steer, at: now, promise });
    if (deliveries.size > 256) deliveries.delete(deliveries.keys().next().value!);
    void promise.catch(() => { if (!pasted && deliveries.get(key)?.promise === promise) deliveries.delete(key); });
  }
  return promise;
}
export function terminalInterrupt(id: string) {
  return serialWrite(id, async () => {
    const pane = await writablePane(id);
    await tmux(pane.socket, ['send-keys', '-t', pane.target, 'Escape']);
    return { terminal: terminalCapability };
  });
}
