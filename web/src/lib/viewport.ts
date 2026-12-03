/**
 * Keeps the app inside the part of the screen the keyboard leaves visible.
 *
 * Android honours `interactive-widget=resizes-content` and shrinks the layout
 * viewport for the keyboard. iOS Safari — and the home-screen PWA — does not:
 * the keyboard covers the bottom of the page, so the composer and every
 * bottom sheet sat underneath it. The visual viewport is the one honest
 * measurement on both, so the shell sizes itself from it (CSS `--vvh`/`--vvt`)
 * and `html[data-keyboard]` drops the home-indicator padding while it is up.
 */

export type ViewportBox = { top: number; height: number; keyboard: boolean };

/** Smaller gaps are toolbars and URL-bar wobble, not a keyboard. */
const KEYBOARD_MIN = 120;

export function viewportBox(
  layoutHeight: number,
  visual: { height: number; offsetTop: number; scale?: number } | null | undefined,
): ViewportBox {
  if (!visual || !(visual.height > 0)) return { top: 0, height: layoutHeight, keyboard: false };
  // Pinch zoom also shrinks the visual viewport; the layout must not follow it.
  if ((visual.scale ?? 1) > 1.01) return { top: 0, height: layoutHeight, keyboard: false };
  const covered = layoutHeight - visual.height;
  const keyboard = covered >= KEYBOARD_MIN;
  return keyboard
    ? { top: Math.max(0, Math.round(visual.offsetTop)), height: Math.round(visual.height), keyboard }
    : { top: 0, height: layoutHeight, keyboard };
}

let installs = 0;
let uninstall: (() => void) | null = null;

/** Start tracking (ref-counted: the gate and the composer both ask). */
export function trackViewport(): () => void {
  if (typeof window === 'undefined') return () => {};
  installs++;
  if (installs === 1) {
    const vv = window.visualViewport;
    const root = document.documentElement;
    let frame = 0;
    const apply = () => {
      frame = 0;
      const box = viewportBox(window.innerHeight, vv);
      if (box.keyboard) {
        root.style.setProperty('--vvh', `${box.height}px`);
        root.style.setProperty('--vvt', `${box.top}px`);
        root.dataset.keyboard = '';
      } else {
        root.style.removeProperty('--vvh');
        root.style.removeProperty('--vvt');
        delete root.dataset.keyboard;
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(apply); };
    vv?.addEventListener('resize', schedule);
    vv?.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    apply();
    uninstall = () => {
      cancelAnimationFrame(frame);
      vv?.removeEventListener('resize', schedule);
      vv?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      root.style.removeProperty('--vvh');
      root.style.removeProperty('--vvt');
      delete root.dataset.keyboard;
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    installs--;
    if (installs === 0) { uninstall?.(); uninstall = null; }
  };
}
