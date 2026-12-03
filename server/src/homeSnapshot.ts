/** A reachable bridge can still be serving an old persisted house snapshot. */
export function assertFreshHomeSnapshot(body: { observed_at?: unknown; stale?: unknown }, now = Date.now()): void {
  const observed = body.observed_at;
  if (body.stale === true || typeof observed !== 'number' || !Number.isFinite(observed) ||
      observed <= 0 || observed * 1000 > now + 60_000 || now - observed * 1000 > 10 * 60_000) {
    throw new Error('Live device status is unavailable. The home bridge is serving an old snapshot; check it can reach the house over the LAN.');
  }
}
