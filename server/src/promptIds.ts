/**
 * Approval and question ids, seeded per helm process.
 *
 * A phone can hold a prompt card across a helm restart (every deploy is one).
 * When each process counted its ids up from the same base, the restarted helm
 * handed the card's id to a different prompt, and a tap on the old card
 * answered the new one. Each counter now starts at an offset taken from the
 * boot time, in seconds, inside its engine's own range, so the ranges other
 * code relies on (Claude 1M–5M, Codex string ids 5M, Codex questions 6M, Hermes
 * 7M and 8M, Claude questions from 9M; live terminals from 2e9; laptop prompts
 * negative, past -1e12) are unchanged. A later boot starts later in the range:
 * it can only meet an id the previous process used if that process minted
 * more prompts than it lived seconds.
 */
export const BOOT_SECONDS = Math.floor(Date.now() / 1000);

/** Next-id function over `[base, base + width)`, starting at `seed % width` and wrapping inside the range. */
export function promptIdCounter(base: number, width: number, seed: number = BOOT_SECONDS): () => number {
  if (!Number.isSafeInteger(base) || !Number.isSafeInteger(width) || width <= 0) throw new Error('Invalid prompt id range.');
  let next = ((Math.floor(seed) % width) + width) % width;
  return () => {
    const id = base + next;
    next = (next + 1) % width;
    return id;
  };
}
