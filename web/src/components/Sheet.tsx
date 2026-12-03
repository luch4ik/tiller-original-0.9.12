import { tr } from '../lib/i18n';
/**
 * The one overlay. Rises from the bottom — the reachable edge — capped so the
 * transcript stays visible behind it. Drag the grip (or header) down to
 * dismiss; the body keeps native scrolling. The drawer variant slides in from
 * the left and swipes back out the same way. Back (Android, browser) closes
 * the top sheet instead of leaving the app (lib/backLayers.ts).
 */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { AnimatePresence, motion, useDragControls, useReducedMotion } from 'motion/react';
import { backLayers } from '../lib/backLayers';
import { SLIDE } from '../lib/motion';

type Props = {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  side?: boolean;
  compact?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
};

export function Sheet({ open, title, onClose, children, side = false, compact = false, returnFocusRef }: Props) {
  const drag = useDragControls();
  const reduced = useReducedMotion();
  const dialog = useRef<HTMLDialogElement>(null);
  // Capture the explicit opener while the sheet is open. By the time the
  // exit animation unmounts the dialog, a parent may already have changed
  // which sheet is selected and therefore stopped passing returnFocusRef.
  const returnTarget = useRef<HTMLElement | null>(null);
  const dismiss = onClose;
  // Back must reach whichever onClose is current, without re-registering the
  // layer (and churning history) every time the parent re-renders.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    return backLayers().open(() => closeRef.current());
  }, [open]);
  const keepKeyboardInside = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Tab') return;
    const node = dialog.current;
    if (!node) return;
    const focusable = Array.from(node.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    )).filter((element) => element.getClientRects().length > 0);
    if (!focusable.length) return;
    const current = focusable.indexOf(document.activeElement as HTMLElement);
    // Let native tab order handle the interior; wrap only at the boundaries.
    const next = event.shiftKey
      ? (current <= 0 ? focusable.length - 1 : null)
      : (current < 0 || current === focusable.length - 1 ? 0 : null);
    if (next === null) return;
    event.preventDefault();
    focusable[next].focus();
  };

  // The dialog while it is open. React clears `dialog` before the exit
  // animation ends, and the sheet must stay in the top layer until then: a
  // closed <dialog> is display:none, so closing it when `open` flips would
  // snap every exit (2026-09-20 review).
  const live = useRef<HTMLDialogElement | null>(null);
  const isOpen = useRef(open);
  isOpen.current = open;
  const settle = () => {
    const node = live.current;
    live.current = null;
    if (node?.open) node.close();
    // Restore only after leaving the modal top layer. The opener was captured
    // before showModal() focused a descendant, and is not recaptured on list
    // refreshes or when the parent clears the selected sheet.
    const target = returnTarget.current;
    returnTarget.current = null;
    if (target?.isConnected) target.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!open) return;
    const node = dialog.current;
    // Reopened mid-exit: the same dialog is still modal; keep its opener.
    if (!node || node.open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    returnTarget.current = returnFocusRef?.current ?? previous;
    live.current = node;
    node.showModal();
  }, [open]);
  // Unmounted while open (no exit runs): leave the top layer and give focus back at once.
  useEffect(() => () => settle(), []);

  return (
    // The dialog closes once the exit has finished, not when `open` flips.
    <AnimatePresence onExitComplete={() => { if (!isOpen.current) settle(); }}>
      {open && (
        <dialog ref={dialog} className="overlay" aria-label={title}
          onCancel={event => { event.preventDefault(); dismiss(); }}
          onKeyDown={keepKeyboardInside}
          onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
          <motion.div
            className={compact ? 'sheet sheet--compact' : side ? 'sheet sheet--drawer' : 'sheet'}
            initial={reduced ? false : compact ? { transform: 'translateY(10px) scale(0.97)', opacity: 0 } : side ? { x: '-104%', borderTopRightRadius: 48, borderBottomRightRadius: 48 } : { y: '104%' }}
            animate={compact ? { transform: 'translateY(0px) scale(1)', opacity: 1 } : side ? { x: 0, y: 0, borderTopRightRadius: 20, borderBottomRightRadius: 20 } : { x: 0, y: 0, opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : compact ? { transform: 'translateY(6px) scale(0.98)', opacity: 0 } : side ? { x: '-104%', borderTopRightRadius: 48, borderBottomRightRadius: 48 } : { y: '104%' }}
            transition={reduced ? { duration: 0 } : compact ? { duration: 0.18, ease: [0.23, 1, 0.32, 1] } : SLIDE}
            // Bottom sheets drag down from the grip only (the body scrolls);
            // the drawer follows a horizontal swipe anywhere on it — motion
            // sets touch-action: pan-y, so its list still scrolls natively.
            drag={compact ? false : side ? 'x' : 'y'}
            dragControls={drag}
            dragListener={side}
            dragDirectionLock={side}
            dragConstraints={side ? { left: 0, right: 0 } : { top: 0, bottom: 0 }}
            dragElastic={side ? { left: 0.9, right: 0 } : { top: 0, bottom: 0.9 }}
            onDragEnd={(_, info) => {
              if (side ? info.offset.x < -80 || info.velocity.x < -500 : info.offset.y > 90 || info.velocity.y > 600) dismiss();
            }}
          >
            <div
              className="sheet__handle"
              onPointerDown={(event) => { if (!side && !compact) drag.start(event); }}
              style={{ touchAction: 'none' }}
            >
              {!side && !compact && <div className="sheet__grip" />}
              <header className="sheet__head">{title}</header>
              <button type="button" className="sheet__close iconbtn" aria-label={tr("Close")} onClick={dismiss}>×</button>
            </div>
            <div className="sheet__body">{children}</div>
          </motion.div>
        </dialog>
      )}
    </AnimatePresence>
  );
}
