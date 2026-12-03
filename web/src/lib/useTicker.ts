import { useEffect, useState } from 'react';

/**
 * One shared one-second clock. Every live label (the thinking time, the
 * quiet count, the stop deadline) reads the same tick, so they agree with
 * each other and the page runs one interval instead of one per label — and
 * none at all while nothing is in flight.
 */
const listeners = new Set<(now: number) => void>();
let timer: ReturnType<typeof setInterval> | null = null;

export function subscribeTicker(listener: (now: number) => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => {
    const now = Date.now();
    for (const notify of listeners) notify(now);
  }, 1_000);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** The wall clock, re-rendering once a second while `active`. */
export function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    return subscribeTicker(setNow);
  }, [active]);
  return now;
}
