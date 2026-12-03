/**
 * Which engine a thread belongs to, read from its id. The helm mints engine
 * threads with a prefix (`hermes-…`, `claude-…`, `terminal-…` for a laptop
 * Codex TUI); a bare id is a Codex app-server thread. Call sites used to
 * guess this each in their own way and disagreed about `terminal-`.
 */
export type Engine = 'hermes' | 'claude' | 'terminal' | 'codex';

export function engineOf(threadId: string | null | undefined): Engine | null {
  if (!threadId) return null;
  if (threadId.startsWith('hermes-')) return 'hermes';
  if (threadId.startsWith('claude-')) return 'claude';
  if (threadId.startsWith('terminal-')) return 'terminal';
  return 'codex';
}

/** The name a person sees for the engine — a laptop terminal is a Codex TUI. */
export function engineName(engine: Engine | null): string {
  if (engine === 'hermes') return 'Hermes';
  if (engine === 'claude') return 'Claude';
  return 'Codex';
}
