/**
 * The motion vocabulary. Four springs, used everywhere — nothing animates with
 * an ad-hoc curve, which is what makes the whole surface feel like one machine.
 *
 *   SNAP  — entrances and small state flips; quick, no overshoot
 *   POP   — badges, chips, decisions; a touch of overshoot so it's *felt*
 *   GLIDE — height/reflow; soft, settles without bounce
 *   SLIDE — sheets and docks; heavy panel, critically damped
 */
import type { Transition } from 'motion/react';

export const SNAP: Transition = { type: 'spring', stiffness: 560, damping: 42, mass: 0.75 };
export const POP: Transition = { type: 'spring', stiffness: 640, damping: 28, mass: 0.6 };
export const GLIDE: Transition = { type: 'spring', stiffness: 300, damping: 34 };
export const SLIDE: Transition = { type: 'spring', stiffness: 420, damping: 42, mass: 0.9 };

/**
 * Press feedback: firm, and it does not overshoot. A button that bounces back
 * past its resting size did not get pushed, it got flicked.
 *
 * POP was being used for `whileTap` on the composer's send/stop buttons and on
 * every approval-dock action — damping 28 against stiffness 640 and mass 0.6 is
 * a damping ratio of 0.71, which is a visible bounce. This is the exact
 * critically-damped spring the Compose client presses with
 * (`Motion.press = spring(1f, 900f)`): mass 1, stiffness 900, so damping is
 * 2 * sqrt(900 * 1) = 60 and the ratio is 1.0.
 */
export const PRESS: Transition = { type: 'spring', stiffness: 900, damping: 60, mass: 1 };

/**
 * Standard item entrance. Opacity + transform only — both compositable, so a
 * whole hydrated history can stagger in without starving the main thread
 * (a blur() filter here froze 90-item hydrations on weak GPUs).
 */
export const rise = {
  initial: { opacity: 0, y: 10 },
  animate: { opacity: 1, y: 0 },
  transition: SNAP,
} as const;

/** Collapsible container — height springs, content fades slightly behind it. */
export const unfold = {
  initial: { height: 0, opacity: 0 },
  animate: { height: 'auto', opacity: 1 },
  exit: { height: 0, opacity: 0 },
  transition: GLIDE,
} as const;
