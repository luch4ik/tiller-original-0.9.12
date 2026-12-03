export function formatWorkedTime(elapsedMs: number): string {
  const seconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
}

export function turnElapsedMs(elapsedMs: unknown, startedAt: number | null, now = Date.now()): number | null {
  if (typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0) return elapsedMs;
  return startedAt == null ? null : Math.max(0, now - startedAt);
}
