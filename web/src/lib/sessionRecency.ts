export function subduedSession(updatedAt: number, now: number, current = false): boolean {
  return !current && (!Number.isFinite(updatedAt) || updatedAt <= 0 || now / 1000 - updatedAt > 15 * 60);
}
