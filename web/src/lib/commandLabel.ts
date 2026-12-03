/**
 * A short human label for a shell command — "Ran tests", "Read styles.css",
 * "Checked git status" — for the tool-step row when the narration lane is
 * down or still answering. Before this every command read "Command finished",
 * so a screen of steps said nothing at all.
 *
 * Only the program, a recognised subcommand, a file's basename and a URL's
 * host are ever surfaced. Flags and free arguments are dropped: that is where
 * tokens, passwords and private prompts live.
 */
import { stripShellWrapper } from './format';

export type CommandLabel = { doing: string; done: string };

const pair = (doing: string, done: string): CommandLabel => ({ doing, done });

/** Shell words, honouring simple quotes — enough for labelling, not for running. */
export function shellWords(segment: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote: string | null = null;
  let started = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || current) words.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started || current) words.push(current);
  return words;
}

/** Wrappers that do not change what a command is about. */
const PASSTHROUGH = new Set(['sudo', 'time', 'nice', 'nohup', 'env', 'command', 'exec', 'stdbuf']);

/**
 * The command that names the step: the first segment of a `&&`/`;`/`|`
 * chain that is not a `cd`, an export or an env assignment.
 */
function mainWords(command: string): string[] {
  const segments = command.split(/&&|\|\||;|\||\n/).map((s) => s.trim().replace(/^[({]\s*/, '').replace(/\s*[)}]$/, '')).filter(Boolean);
  for (const segment of segments) {
    let words = shellWords(segment);
    while (words.length) {
      const head = words[0];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) words = words.slice(1);
      else if (PASSTHROUGH.has(head)) words = words.slice(1);
      else if (head === 'timeout') words = words.slice(words[1] && /^\d/.test(words[1]) ? 2 : 1);
      else break;
    }
    if (!words.length) continue;
    if (['cd', 'pushd', 'popd', 'export', 'set', 'source', '.', 'true', ':'].includes(words[0])) continue;
    return words;
  }
  return [];
}

const basename = (path: string): string => {
  const clean = path.replace(/\/+$/, '');
  return clean.split('/').filter(Boolean).at(-1) ?? clean;
};

/** Plain words only — a subcommand, never a value. */
const isWord = (value: string | undefined): value is string => !!value && /^[a-z][a-z0-9-]{0,23}$/.test(value);

/** Arguments that are not flags. */
const operands = (words: string[]): string[] => words.slice(1).filter((w) => !w.startsWith('-'));

/** The last operand that looks like a file or directory, as its basename. */
function fileTarget(candidates: string[]): string | null {
  const paths = candidates.filter((w) => /[./]/.test(w) && !/^[a-z]+:\/\//i.test(w) && !/[=$`*<>]/.test(w));
  const name = paths.length ? basename(paths[paths.length - 1]) : '';
  return name && name !== '.' && name !== '..' ? name : null;
}

function urlHost(words: string[]): string | null {
  for (const word of words) {
    if (!/^https?:\/\//i.test(word)) continue;
    try {
      return new URL(word).host;
    } catch {
      /* not a URL after all */
    }
  }
  return null;
}

const TEST_RUNNERS = new Set(['vitest', 'jest', 'pytest', 'mocha', 'ava', 'tap', 'playwright']);
const SCRIPT_KEYWORDS = new Set(['for', 'while', 'until', 'if', 'case', 'select', 'function', 'do', 'then']);

function packageScript(words: string[]): CommandLabel | null {
  const program = basename(words[0]);
  let sub = words[1];
  let script: string | undefined;
  if (program === 'npx' || program === 'bunx' || (program === 'pnpm' && sub === 'dlx') || (program === 'pnpm' && sub === 'exec')) {
    const rest = program === 'pnpm' ? words.slice(2) : words.slice(1).filter((w, i) => i > 0 || !w.startsWith('-'));
    return rest.length ? labelFromWords(rest) : null;
  }
  if (sub === 'run' || sub === 'run-script') script = words[2];
  else if (program === 'yarn' || program === 'pnpm' || program === 'bun') {
    if (sub && !['install', 'i', 'add', 'ci', 'remove', 'rm', 'test', 't', 'build', 'exec', 'x'].includes(sub)) script = sub;
  }
  const target = script ?? sub;
  if (target === 'test' || target === 't' || target?.startsWith('test:')) return pair('Running tests', 'Ran tests');
  if (target === 'install' || target === 'i' || target === 'ci' || target === 'add') return pair('Installing packages', 'Installed packages');
  if (target === 'build' || target?.startsWith('build:')) return pair('Building the project', 'Built the project');
  if (target === 'typecheck' || target === 'type-check' || target === 'tsc') return pair('Type-checking', 'Type-checked');
  if (target === 'lint' || target?.startsWith('lint:')) return pair('Linting', 'Linted');
  if (target === 'dev' || target === 'start' || target === 'serve') return pair('Starting the dev server', 'Started the dev server');
  if (isWord(script)) return pair(`Running the ${script} script`, `Ran the ${script} script`);
  if (isWord(sub)) return pair(`Running ${program} ${sub}`, `Ran ${program} ${sub}`);
  return pair(`Running ${program}`, `Ran ${program}`);
}

const GIT: Record<string, CommandLabel> = {
  status: pair('Checking git status', 'Checked git status'),
  diff: pair('Viewing the diff', 'Viewed the diff'),
  log: pair('Reading git history', 'Read git history'),
  show: pair('Viewing a commit', 'Viewed a commit'),
  blame: pair('Reading git blame', 'Read git blame'),
  add: pair('Staging changes', 'Staged changes'),
  commit: pair('Committing', 'Committed changes'),
  push: pair('Pushing', 'Pushed to the remote'),
  pull: pair('Pulling', 'Pulled from the remote'),
  fetch: pair('Fetching', 'Fetched from the remote'),
  checkout: pair('Switching branch', 'Switched branch'),
  switch: pair('Switching branch', 'Switched branch'),
  branch: pair('Listing branches', 'Listed branches'),
  stash: pair('Stashing changes', 'Stashed changes'),
  rebase: pair('Rebasing', 'Rebased'),
  merge: pair('Merging', 'Merged'),
  clone: pair('Cloning a repository', 'Cloned a repository'),
  grep: pair('Searching the repository', 'Searched the repository'),
  'rev-parse': pair('Reading git refs', 'Read git refs'),
  worktree: pair('Checking worktrees', 'Checked worktrees'),
};

function labelFromWords(words: string[]): CommandLabel | null {
  if (!words.length) return null;
  const program = basename(words[0]);
  // Only the word straight after the program can be a subcommand: a later
  // bare word is usually a flag's value (`mysql -u root`).
  const sub = words[1];
  const file = fileTarget(operands(words));
  if (SCRIPT_KEYWORDS.has(program)) return pair('Running a shell script', 'Ran a shell script');
  switch (program) {
    case 'cat': case 'head': case 'tail': case 'less': case 'more': case 'bat': case 'nl': case 'awk':
      return file ? pair(`Reading ${file}`, `Read ${file}`) : pair('Reading output', 'Read output');
    case 'sed':
      if (words.some((w) => w === '-i' || w.startsWith('-i'))) return file ? pair(`Editing ${file}`, `Edited ${file}`) : pair('Editing a file', 'Edited a file');
      return file ? pair(`Reading ${file}`, `Read ${file}`) : pair('Reading output', 'Read output');
    case 'wc':
      return file ? pair(`Counting lines in ${file}`, `Counted lines in ${file}`) : pair('Counting lines', 'Counted lines');
    case 'ls': case 'tree': case 'eza': case 'exa': case 'du': case 'stat':
      return file ? pair(`Listing ${file}`, `Listed ${file}`) : pair('Listing files', 'Listed files');
    case 'rg': case 'grep': case 'egrep': case 'ag': case 'ack': {
      // The first operand is the pattern — an argument, not a place.
      const place = fileTarget(operands(words).slice(1));
      return place ? pair(`Searching ${place}`, `Searched ${place}`) : pair('Searching files', 'Searched files');
    }
    case 'find': case 'fd': case 'locate':
      return pair('Finding files', 'Found files');
    case 'git':
      return (sub ? GIT[sub] : undefined) ?? (isWord(sub) ? pair(`Running git ${sub}`, `Ran git ${sub}`) : pair('Running git', 'Ran git'));
    case 'npm': case 'pnpm': case 'yarn': case 'bun': case 'npx': case 'bunx':
      return packageScript(words);
    case 'tsc':
      return pair('Type-checking', 'Type-checked');
    case 'eslint': case 'ruff': case 'flake8': case 'ktlint': case 'golangci-lint':
      return pair('Linting', 'Linted');
    case 'prettier': case 'black': case 'gofmt':
      return pair('Formatting', 'Formatted');
    case 'cargo': case 'go': case 'gradle': case './gradlew': case 'gradlew': case 'mvn':
      if (sub === 'test' || sub === 'check') return pair('Running tests', 'Ran tests');
      if (sub === 'build' || sub === 'assemble' || sub === 'assembleDebug' || sub === 'compile') return pair('Building the project', 'Built the project');
      return isWord(sub) ? pair(`Running ${program} ${sub}`, `Ran ${program} ${sub}`) : pair(`Running ${program}`, `Ran ${program}`);
    case 'make':
      if (sub === 'test' || sub === 'check') return pair('Running tests', 'Ran tests');
      return isWord(sub) ? pair(`Running make ${sub}`, `Ran make ${sub}`) : pair('Building the project', 'Built the project');
    case 'vite': case 'webpack': case 'esbuild': case 'rollup':
      return pair('Building the project', 'Built the project');
    case 'python': case 'python3': case 'node': case 'tsx': case 'ts-node': case 'deno': case 'ruby': case 'perl': case 'php': {
      if (words.includes('-m') && words[words.indexOf('-m') + 1] === 'pytest') return pair('Running tests', 'Ran tests');
      if (words.includes('--test')) return pair('Running tests', 'Ran tests');
      if (words.some((w) => w === '-c' || w === '-e' || w === '--eval')) {
        const lang = program.startsWith('python') ? 'Python' : program === 'node' || program.startsWith('ts') ? 'Node' : program;
        return pair(`Running a ${lang} snippet`, `Ran a ${lang} snippet`);
      }
      const script = operands(words).find((w) => /\.[a-z]+$/i.test(w));
      return script ? pair(`Running ${basename(script)}`, `Ran ${basename(script)}`) : pair(`Running ${program}`, `Ran ${program}`);
    }
    case 'curl': case 'wget': case 'http': case 'xh': {
      const host = urlHost(words);
      return host ? pair(`Fetching ${host}`, `Fetched ${host}`) : pair('Fetching a URL', 'Fetched a URL');
    }
    case 'mkdir':
      return file ? pair(`Creating ${file}`, `Created ${file}`) : pair('Creating a folder', 'Created a folder');
    case 'touch':
      return file ? pair(`Creating ${file}`, `Created ${file}`) : pair('Creating a file', 'Created a file');
    case 'rm': case 'rmdir': case 'unlink':
      return file ? pair(`Removing ${file}`, `Removed ${file}`) : pair('Removing files', 'Removed files');
    case 'mv':
      return file ? pair(`Moving to ${file}`, `Moved to ${file}`) : pair('Moving files', 'Moved files');
    case 'cp':
      return file ? pair(`Copying to ${file}`, `Copied to ${file}`) : pair('Copying files', 'Copied files');
    case 'chmod': case 'chown':
      return file ? pair(`Changing permissions on ${file}`, `Changed permissions on ${file}`) : pair('Changing permissions', 'Changed permissions');
    case 'apply_patch': case 'patch':
      return pair('Applying a patch', 'Applied a patch');
    case 'pwd':
      return pair('Checking the working directory', 'Checked the working directory');
    case 'which': case 'whereis': case 'type':
      return pair('Locating a program', 'Located a program');
    case 'sleep':
      return pair('Waiting', 'Waited');
    case 'echo': case 'printf':
      return pair('Printing text', 'Printed text');
    case 'diff': case 'cmp':
      return pair('Comparing files', 'Compared files');
    case 'jq': case 'yq':
      return file ? pair(`Reading ${file}`, `Read ${file}`) : pair('Reading JSON', 'Read JSON');
    case 'journalctl':
      return pair('Reading logs', 'Read logs');
    case 'ps': case 'pgrep': case 'top': case 'htop':
      return pair('Checking processes', 'Checked processes');
    case 'kill': case 'pkill': case 'killall':
      return pair('Stopping a process', 'Stopped a process');
    case 'tar': case 'zip': case 'unzip': case 'gzip': case 'gunzip':
      return pair('Packing files', 'Packed files');
  }
  if (TEST_RUNNERS.has(program)) return pair('Running tests', 'Ran tests');
  if (!/^[\w.+-]{1,32}$/.test(program)) return null;
  return isWord(sub) ? pair(`Running ${program} ${sub}`, `Ran ${program} ${sub}`) : pair(`Running ${program}`, `Ran ${program}`);
}

/** `command` may be a string or the argv array codex sends. */
export function commandLabel(command: unknown): CommandLabel {
  let text = typeof command === 'string' ? command : '';
  if (Array.isArray(command)) {
    const argv = command.map(String);
    // `["bash", "-lc", "npm test"]`: the script is the last word, unquoted.
    const shell = argv.length >= 3 && /(^|\/)(ba|z|da|fi|k)?sh$/.test(argv[0]) && /^-\w*c$/.test(argv[argv.length - 2]);
    text = shell ? argv[argv.length - 1] : argv.join(' ');
  }
  const inner = stripShellWrapper(text);
  return labelFromWords(mainWords(inner)) ?? pair('Running a command', 'Ran a command');
}
