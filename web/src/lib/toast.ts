/**
 * One quiet confirmation at a time ("Copied"). A store, not a context, so a
 * code block deep in a message can say it without prop threading.
 */
import { useSyncExternalStore } from 'react';

export type Toast = { id: number; text: string };

let current: Toast | null = null;
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function toast(text: string, ms = 1600): void {
  current = { id: ++seq, text };
  clearTimeout(timer);
  timer = setTimeout(() => { current = null; notify(); }, ms);
  notify();
}

export function useToast(): Toast | null {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => current,
    () => null,
  );
}

/**
 * Copy text and say so. `navigator.clipboard` needs a secure context and is
 * missing in some embedded webviews; the textarea path covers those.
 */
export async function copyText(text: string, done = 'Copied'): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      toast(done);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    toast(ok ? done : 'Copy failed');
    return ok;
  } catch {
    toast('Copy failed');
    return false;
  }
}
