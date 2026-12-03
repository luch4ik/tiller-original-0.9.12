/**
 * Shows the current toast. Drawn as a manual popover where the browser has
 * them: popovers join the top layer above any open sheet (a modal <dialog>
 * would otherwise cover a plain fixed element — "Copied" from the message
 * menu landed behind its own sheet). Elsewhere it is a fixed pill.
 */
import { useEffect, useRef } from 'react';
import { useToast } from '../lib/toast';

const POPOVER = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;

export function ToastHost() {
  const toast = useToast();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || !POPOVER) return;
    try {
      // Re-show for every toast so it lands above a sheet opened since.
      if (node.matches(':popover-open')) node.hidePopover();
      if (toast) node.showPopover();
    } catch {
      /* not connected yet, or the popover API is partial — the fixed pill still shows */
    }
  }, [toast]);
  return (
    <div
      ref={ref}
      className="toast"
      popover={POPOVER ? 'manual' : undefined}
      role="status"
      aria-live="polite"
      data-open={toast ? '' : undefined}
    >
      {toast?.text}
    </div>
  );
}
