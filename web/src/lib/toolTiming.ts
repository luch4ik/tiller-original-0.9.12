import type {TItem} from './protocol';
export function relativeToolAge(at: unknown, now: number): string | null {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
export function toolTimingLabel(item: TItem, active: boolean, now: number): string | null {
  const terminal = item.completedAtMs != null;
  const running = !terminal && (active || item.status === 'inProgress' || item.status === 'running');
  const age = relativeToolAge(running ? item.updatedAtMs : item.completedAtMs, now);
  if (!age) return null; // Never date historical tools from the time they were opened.
  return `${running ? 'Last updated' : item.status === 'failed' ? 'Failed' : item.status === 'declined' ? 'Declined' : 'Finished'} ${age}`;
}
