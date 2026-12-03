import { formatWorkedTime } from './turnTiming';

/** The thinking a reasoning row shows: the streamed text when there is one.
 * Older helms closed a streamed row with the reply relayed as its `summary`;
 * joining both showed that text twice. */
export function reasoningText(item: { content?: unknown; summary?: unknown; [field: string]: unknown }): string {
  const join = (parts: unknown) => (Array.isArray(parts) ? parts.filter((p) => typeof p === 'string' && p).join('\n\n') : '').trim();
  return join(item.content) || join(item.summary);
}

/** "Thinking" while the step runs, "Thought for 6 s" once it closed with its
 * timings, plain "Thought" for a reopened row (the transcript keeps no timings). */
export function reasoningLabel(item: { startedAtMs?: unknown; completedAtMs?: unknown; [field: string]: unknown }, live: boolean): string {
  if (live) return 'Thinking';
  const started = item.startedAtMs, ended = item.completedAtMs;
  if (typeof started !== 'number' || typeof ended !== 'number' || ended < started) return 'Thought';
  return `Thought for ${formatWorkedTime(Math.max(1000, ended - started))}`;
}

/** The newest `count` non-empty lines: a live step's window, which builds up
 * rather than replacing one line, and never grows past `count` lines. */
export function tailLines(text: string, count: number): string {
  const lines = text.split('\n').map((line) => line.trimEnd()).filter(Boolean);
  return lines.slice(-count).join('\n');
}
