/**
 * Android Back (and the browser's) closes the top sheet instead of leaving
 * the app. While any sheet or the drawer is open there is exactly one extra
 * history entry — the layer — and Back pops it; the top sheet answers by
 * closing, and a layer is pushed again if more sheets are still open. A sheet
 * closed from the UI takes its layer back off the stack, so history never
 * accumulates entries that Back would have to walk through.
 *
 * `history.back()` is asynchronous: until its popstate lands nothing else is
 * pushed, or the late pop would eat the new sheet's layer.
 */

type HistoryLike = Pick<History, 'state' | 'pushState' | 'replaceState' | 'back'>;
type WindowLike = { history: HistoryLike; addEventListener(type: 'popstate', listener: () => void): void };

const LAYER = 'tillerLayer';

export function createBackLayers(win: WindowLike) {
  type Entry = { close: () => void };
  const stack: Entry[] = [];
  let pendingBack = false;
  let started = false;

  const hasLayer = () => {
    const state = win.history.state as Record<string, unknown> | null;
    return !!state && state[LAYER] === true;
  };

  const sync = () => {
    if (pendingBack) return;
    if (stack.length && !hasLayer()) {
      const state = (win.history.state ?? {}) as Record<string, unknown>;
      win.history.pushState({ ...state, [LAYER]: true }, '');
    } else if (!stack.length && hasLayer()) {
      pendingBack = true;
      win.history.back();
    }
  };

  const onPop = () => {
    if (pendingBack) {
      pendingBack = false;
      sync();
      return;
    }
    // The person pressed Back: the top sheet answers it.
    const top = stack.pop();
    top?.close();
    sync();
  };

  const start = () => {
    if (started) return;
    started = true;
    // A reload while a layer was current leaves a stale one: nothing is open
    // to answer it, so the first Back would do nothing. Retire it in place.
    if (hasLayer()) {
      const { [LAYER]: _layer, ...rest } = win.history.state as Record<string, unknown>;
      win.history.replaceState(Object.keys(rest).length ? rest : null, '');
    }
    win.addEventListener('popstate', onPop);
  };

  return {
    /** Register an open sheet; returns the release for when it closes. */
    open(close: () => void): () => void {
      start();
      const entry: Entry = { close };
      stack.push(entry);
      sync();
      return () => {
        const index = stack.indexOf(entry);
        if (index < 0) return; // already closed by Back
        stack.splice(index, 1);
        sync();
      };
    },
    get depth() { return stack.length; },
  };
}

let shared: ReturnType<typeof createBackLayers> | null = null;

/** The app-wide instance (lazily, so tests and SSR never touch `window`). */
export function backLayers() {
  shared ??= createBackLayers(window);
  return shared;
}
