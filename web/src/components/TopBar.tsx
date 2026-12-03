import { tr } from '../lib/i18n';
/**
 * Status bar: drawer, thread identity, route. Navigation lives in the drawer
 * alone (the locked system: no gear, no "+" up here — both are the drawer's
 * first rows). Strips slide out beneath it only when something needs saying:
 * the link is in trouble, or a new version is ready. It also hosts the toast
 * and the left-edge swipe that opens the drawer.
 */
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { GLIDE } from '../lib/motion';
import { routeTitle } from '../lib/routeLabel';
import type { Helm } from '../lib/useHelm';
import { Menu } from './Icons';
import { ModelSheet, preloadSheets } from './LazySheets';
import { Sheet } from './Sheet';
import { ToastHost } from './Toast';
import { UpdateStrip } from './UpdateStrip';

type Props = {
  helm: Helm;
  onThreads: () => void;
  /** Kept for callers; settings are reached through the drawer now. */
  onSettings?: () => void;
  navigationButtonRef?: RefObject<HTMLButtonElement | null>;
};

/** A swipe that starts this close to the left edge opens the drawer. */
const EDGE = 24;

function useEdgeSwipe(open: () => void) {
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    let start: { x: number; y: number; id: number } | null = null;
    const down = (event: TouchEvent) => {
      const touch = event.touches[0];
      // Not while a sheet is up: that layer owns the gesture.
      start = event.touches.length === 1 && touch.clientX <= EDGE && !document.querySelector('dialog[open]')
        ? { x: touch.clientX, y: touch.clientY, id: touch.identifier }
        : null;
    };
    const move = (event: TouchEvent) => {
      if (!start) return;
      const touch = Array.from(event.touches).find((t) => t.identifier === start!.id);
      if (!touch) return;
      const dx = touch.clientX - start.x;
      const dy = Math.abs(touch.clientY - start.y);
      if (dy > 24 && dy > dx) { start = null; return; } // a scroll, not a swipe
      if (dx > 56 && dx > dy * 1.5) { start = null; openRef.current(); }
    };
    const end = () => { start = null; };
    document.addEventListener('touchstart', down, { passive: true });
    document.addEventListener('touchmove', move, { passive: true });
    document.addEventListener('touchend', end, { passive: true });
    document.addEventListener('touchcancel', end, { passive: true });
    return () => {
      document.removeEventListener('touchstart', down);
      document.removeEventListener('touchmove', move);
      document.removeEventListener('touchend', end);
      document.removeEventListener('touchcancel', end);
    };
  }, []);
}

export function TopBar({ helm, onThreads, navigationButtonRef }: Props) {
  const { state, conn } = helm;
  const [modelsOpen, setModelsOpen] = useState(false);
  useEdgeSwipe(onThreads);
  const lamp =
    conn !== 'online' ? 'off' : state.runState === 'running'
      ? 'running'
      : state.notice || state.codexDown
        ? 'error'
        : 'idle';

  const title = state.threadName || null;
  const trouble = conn === 'reconnecting' || conn === 'offline';
  const route = state.routeLabel || (state.threadModel && state.threadModel !== helm.model?.id ? state.threadModel.split('::').at(-1)! : helm.model ? routeTitle(helm.model) : 'Default model');

  return (
    <>
      {/* One grid row for the bar and its strips: the shell's grid has three
          rows, and a strip appearing as a sibling used to take the
          transcript's flexible row. */}
      <div className="topchrome">
      <header className="topbar">
        <button
          ref={navigationButtonRef}
          type="button"
          className="iconbtn"
          aria-label={tr("Open navigation")}
          onPointerDown={() => void preloadSheets().catch(() => undefined)}
          onClick={onThreads}
        >
          <Menu />
        </button>
        <div className="topbar__identity">
          <h1 className="wordmark">{title || (state.threadId ? 'Conversation' : 'Tiller')}</h1>
          <button
            type="button"
            className="topbar__model"
            disabled={state.readOnly}
            onPointerDown={() => void preloadSheets().catch(() => undefined)}
            onClick={() => setModelsOpen(true)}
            aria-label={state.readOnly ? `Session model: ${route}` : `Model: ${route}. Choose model`}
          >
            {lamp === 'error'
              ? <span className="lamp lamp--failed" aria-hidden>✕</span>
              : <span className="lamp" data-state={lamp} aria-hidden />}
            <span className="topbar__route">{route}</span>
          </button>
        </div>
        <span aria-hidden />
      </header>

      <AnimatePresence>
        {trouble && (
          <motion.div
            className="linkbar"
            data-state={conn}
            initial={false}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={GLIDE}
            role="status"
          >
            <span className="linkbar__text shimmer">
              {conn === 'offline' ? 'Offline — waiting for the network' : 'Link lost — reconnecting'}
            </span>
          </motion.div>
        )}
      </AnimatePresence>
      <UpdateStrip />
      </div>
      <ToastHost />
      <Sheet open={modelsOpen} title={tr("Model")} onClose={() => setModelsOpen(false)}>
        {modelsOpen && <ModelSheet helm={helm} close={() => setModelsOpen(false)} />}
      </Sheet>
    </>
  );
}
