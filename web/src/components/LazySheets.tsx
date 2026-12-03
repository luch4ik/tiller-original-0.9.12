/**
 * The sheets (drawer, settings, models, devices, calls) are most of the app's
 * code and none of its first screen, so they load on demand: the same
 * components under the same names, each behind its own Suspense. The chunk is
 * fetched on the first idle moment after launch and the moment a thumb lands
 * on the menu, so opening one rarely waits.
 */
import { lazy, Suspense, type ComponentProps, type ComponentType } from 'react';
import type * as Sheets from './sheets';

let pending: Promise<typeof Sheets> | null = null;
export function preloadSheets(): Promise<typeof Sheets> {
  pending ??= import('./sheets').catch((error) => { pending = null; throw error; });
  return pending;
}

function Loading() {
  return <p className="list__empty shimmer" role="status">Loading…</p>;
}

function lazySheet<K extends 'ThreadsSheet' | 'ModelSheet' | 'ModeSheet' | 'WorkdirSheet' | 'SettingsSheet'>(name: K) {
  const Lazy = lazy(() => preloadSheets().then((mod) => ({ default: mod[name] as ComponentType<any> })));
  return function SheetLoader(props: ComponentProps<(typeof Sheets)[K]>) {
    return <Suspense fallback={<Loading />}><Lazy {...props} /></Suspense>;
  };
}

export const ThreadsSheet = lazySheet('ThreadsSheet');
export const ModelSheet = lazySheet('ModelSheet');
export const ModeSheet = lazySheet('ModeSheet');
export const WorkdirSheet = lazySheet('WorkdirSheet');
export const SettingsSheet = lazySheet('SettingsSheet');

// Warm the chunk once the first screen is up, off the critical path.
if (typeof window !== 'undefined') {
  const warm = () => { void preloadSheets().catch(() => undefined); };
  const idle = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  window.addEventListener('load', () => (idle ? idle(warm, { timeout: 4000 }) : setTimeout(warm, 2000)), { once: true });
}
