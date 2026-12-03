/**
 * Long-press detection with drift cancel — the mobile gesture for "more".
 * Returns pointer handlers to spread onto an element. Suppresses the native
 * context menu so the app's own menu owns the moment.
 */
import { useCallback, useRef } from 'react';
import { buzz } from './haptics';

export function useLongPress(onLong: () => void, ms = 420) {
  const timer = useRef<number>(0);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);

  const clear = useCallback(() => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = 0;
    origin.current = null;
  }, []);

  const onPointerDown = useCallback(
    (event: React.PointerEvent) => {
      fired.current = false;
      origin.current = { x: event.clientX, y: event.clientY };
      timer.current = window.setTimeout(() => {
        fired.current = true;
        buzz(14);
        onLong();
      }, ms);
    },
    [onLong, ms],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent) => {
      const start = origin.current;
      if (!start) return;
      const drift = Math.hypot(event.clientX - start.x, event.clientY - start.y);
      if (drift > 12) clear();
    },
    [clear],
  );

  const onContextMenu = useCallback(
    (event: React.MouseEvent) => {
      // Android fires contextmenu on long-press; desktop fires it on
      // right-click. Both moments are ours — same menu, either input.
      event.preventDefault();
      if (!fired.current) {
        fired.current = true;
        onLong();
      }
    },
    [onLong],
  );

  /** True when the last press was a long one — lets tap handlers bail. */
  const wasLong = useCallback(() => fired.current, []);

  return {
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: clear,
      onPointerLeave: clear,
      onPointerCancel: clear,
      onContextMenu,
    },
    wasLong,
  };
}
