/**
 * Haptic accents for the moments that matter on a phone: an approval landing,
 * a decision made, a message leaving the thumb. No-ops silently everywhere
 * vibration isn't available (desktop, iOS Safari).
 */
export function buzz(pattern: number | number[] = 8): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* not available */
  }
}

export const HAPTIC = {
  send: 6,
  decide: 9,
  stop: 12,
  approval: [14, 70, 14] as number[],
};
