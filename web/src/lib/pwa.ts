/**
 * Home-screen app facts: why notifications are or are not available here, and
 * a quiet check for a newer published build when the app comes back to the
 * foreground (it used to be buried behind a button in Settings).
 */
import type { PushState } from './push';

export type PushEnv = { ios: boolean; standalone: boolean; secure: boolean };

export function pushEnv(): PushEnv {
  if (typeof navigator === 'undefined') return { ios: false, standalone: false, secure: true };
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches)
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return { ios, standalone, secure: typeof isSecureContext === 'boolean' ? isSecureContext : true };
}

/**
 * The line under the push switch. "Not supported by this browser" was wrong
 * on an iPhone: Safari supports web push, but only for an app opened from
 * the Home Screen — the fix is a step the person can take, so say it.
 */
export function pushBlurb(state: PushState | null, env: PushEnv): string {
  if (state === null) return 'Checking notification support…';
  if (state === 'unsupported') {
    if (!env.secure) return 'Notifications need a secure (https) connection to this helm.';
    if (env.ios && !env.standalone) return 'On iPhone, add Tiller to your Home Screen first (Share → Add to Home Screen), then open it from there.';
    if (env.ios) return 'Notifications need iOS 16.4 or later.';
    return 'This browser does not support web notifications.';
  }
  if (state === 'blocked') {
    return env.ios
      ? 'Notifications are off for Tiller — allow them in iOS Settings → Notifications → Tiller.'
      : 'Notifications are blocked for this site — allow them in the browser’s site settings.';
  }
  return state === 'on'
    ? 'Approvals always notify; finished turns notify when no Tiller window is open.'
    : 'Get a notification when your assistant needs approval or finishes while you’re away.';
}

type Check = () => Promise<'available' | 'current'>;

/**
 * Checks at most once per `minGapMs` (focus and visibility fire together, and
 * often), never two at a time, and stops once an update is known.
 */
export function createUpdateWatch(check: Check, minGapMs = 10 * 60_000, now = Date.now) {
  let last = -Infinity;
  let inFlight = false;
  let available = false;
  const listeners = new Set<() => void>();
  return {
    async poke(): Promise<void> {
      if (available || inFlight || now() - last < minGapMs) return;
      inFlight = true;
      last = now();
      try {
        if ((await check()) === 'available') {
          available = true;
          listeners.forEach((l) => l());
        }
      } catch {
        /* offline or mid-deploy: the next foregrounding asks again */
      } finally {
        inFlight = false;
      }
    },
    get available() { return available; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
