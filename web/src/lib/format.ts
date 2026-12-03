/** Pure formatting helpers — no React, no protocol. */

const numberFormat = new Intl.NumberFormat('en-US');

/** 1234 → "1.2k", 1200000 → "1.2M" — for token counters. */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function thousands(n: number): string {
  return numberFormat.format(n);
}

/** Coarse relative time — precision past "yesterday" isn't useful here. */
export function ago(unixSeconds: number): string {
  if (!unixSeconds) return '';
  const seconds = Math.max(0, Date.now() / 1000 - unixSeconds);
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  return `${Math.floor(days / 30)}mo`;
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds ? ` ${seconds}s` : ''}`;
}

/**
 * Keep the tail of a path — the filename identifies it; on a phone the leading
 * directories are noise. Truncation happens here in JS: CSS `direction: rtl`
 * reorders the leading slash and renders paths wrong.
 */
export function shortenPath(path: string, keep = 2): { head: string; name: string } {
  const segments = path.split('/').filter(Boolean);
  const name = segments.pop() ?? path;
  const tail = segments.slice(-keep);
  const elided = segments.length > keep;
  const head = tail.length > 0 ? `${elided ? '…/' : '/'}${tail.join('/')}/` : '';
  return { head, name };
}

/** `/home/example/tiller` → `~/tiller`; long tails elide from the left. */
export function homely(path: string, maxSegments = 2): string {
  const collapsed = path.replace(/^\/home\/[^/]+/, '~').replace(/^\/root\b/, '~');
  const segments = collapsed.split('/').filter((s) => s.length > 0);
  // A home-relative path may keep one extra segment — `~/tiller` beats
  // `…/tiller` — but absolute paths elide to their informative tail.
  const budget = segments[0] === '~' ? maxSegments + 1 : maxSegments;
  if (segments.length <= budget) return collapsed || '/';
  return `…/${segments.slice(-maxSegments).join('/')}`;
}

/**
 * Codex wraps commands in a login shell: `/usr/bin/zsh -lc "actual command"`.
 * The wrapper is pure noise on a meta line — show the payload.
 */
export function stripShellWrapper(command: string): string {
  const match = command.match(
    /^\s*(?:\S*\/)?(?:zsh|bash|sh|dash|fish)\s+(?:-[A-Za-z]+\s+)*(['"])([\s\S]*)\1\s*$/,
  );
  const inner = match ? match[2] : command;
  return inner.replace(/\s+/g, ' ').trim();
}

/** First line, capped — for meta-line targets. */
export function oneLine(text: string, max = 80): string {
  const line = text.split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function countDiff(text: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
  }
  return { added, removed };
}

/**
 * Reasoning summaries usually open with a bold `**Title**` line. That title is
 * the single most scannable thing codex produces — surface it on the meta line.
 */
export function reasoningTitle(parts: string[]): string | null {
  for (const part of parts) {
    const line = part.trimStart().split('\n')[0] ?? '';
    const bold = line.match(/^\*\*(.+?)\*\*/);
    if (bold) return bold[1].trim();
    const plain = line.replace(/[*_#`]/g, '').trim();
    if (plain) return plain.length > 60 ? `${plain.slice(0, 59)}…` : plain;
  }
  return null;
}

/** The live tail of streaming reasoning — the last non-empty line so far. */
export function lastLine(parts: string[]): string | null {
  for (let i = parts.length - 1; i >= 0; i--) {
    const lines = (parts[i] ?? '').split('\n');
    for (let j = lines.length - 1; j >= 0; j--) {
      const clean = lines[j].replace(/[*_#`]/g, '').trim();
      if (clean) return clean;
    }
  }
  return null;
}

/** Codex sends some enums as tagged objects, e.g. `{type:"update"}`. */
export function labelOf(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && 'type' in (value as Record<string, unknown>)) {
    return String((value as Record<string, unknown>).type);
  }
  return null;
}

/** Percentage of context left, clamped for display. */
export function contextLeft(total: number, window: number): number {
  return Math.min(100, Math.max(0, Math.round(100 - (total / window) * 100)));
}
