/** Host history is optional enrichment, never a dependency of cloud chats.
 * Refreshes are single-flight; the next drawer poll sees the latest snapshot. */
export function backgroundHistory<T>(read: (params: unknown) => Promise<T>, initial: () => T, ttlMs = 10_000) {
  let snapshot: T | undefined;
  let pending = false;
  let refreshedAt = -Infinity;
  return (params: unknown): T => {
    if (!pending && Date.now() - refreshedAt >= ttlMs) {
      pending = true;
      void Promise.resolve().then(() => read(params)).then(value => { snapshot = value; })
        .catch(() => { /* Keep the last good snapshot on host failure. */ })
        .finally(() => { pending = false; refreshedAt = Date.now(); });
    }
    return snapshot ?? initial();
  };
}
