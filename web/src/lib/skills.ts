/**
 * The helm's skill catalogue for the `/` palette, fetched on first use and
 * kept for the session (the helm caches it for an hour; it changes when a
 * skill is installed, not per keystroke).
 */
import { useSyncExternalStore } from 'react';
import { parseSkills, type Skill } from './slash';

export type SkillsState =
  | { status: 'idle' | 'loading'; skills: Skill[]; error: null }
  | { status: 'ready'; skills: Skill[]; error: string | null }
  | { status: 'error'; skills: Skill[]; error: string };

let state: SkillsState = { status: 'idle', skills: [], error: null };
const listeners = new Set<() => void>();
const set = (next: SkillsState) => { state = next; listeners.forEach((l) => l()); };

export async function loadSkills(force = false): Promise<void> {
  if (state.status === 'loading' || (!force && state.status === 'ready')) return;
  set({ status: 'loading', skills: state.skills, error: null });
  try {
    const response = await fetch('/api/skills', { credentials: 'same-origin', signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error(response.status === 401 ? 'Signed out of this helm.' : `The helm answered ${response.status}.`);
    const { skills, error } = parseSkills(await response.json());
    // A helm that reports an error with no list is a failure, not "no skills".
    if (error && !skills.length) set({ status: 'error', skills: [], error });
    else set({ status: 'ready', skills, error });
  } catch (error) {
    const message = (error as Error).name === 'TimeoutError' ? 'The helm took too long to list skills.' : (error as Error).message || 'Skills could not be loaded.';
    set({ status: 'error', skills: state.skills, error: message });
  }
}

export function useSkills(): SkillsState {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => state,
    () => state,
  );
}
