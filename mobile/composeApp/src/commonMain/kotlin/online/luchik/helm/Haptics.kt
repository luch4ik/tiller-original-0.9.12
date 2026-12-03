package online.luchik.helm

/**
 * Haptic accents for the moments that matter on a phone — the web client's
 * `haptics.ts` map, expressed natively. No-ops wherever vibration isn't a
 * thing (desktop).
 */
expect object Haptics {
    /** A message leaving the thumb (6ms-class light tick). */
    fun send()

    /** An approval decision made (9ms). */
    fun decide()

    /** Stopping the turn (12ms, heavier). */
    fun stop()

    /** An approval landing — the one moment worth pulling the hand back. */
    fun approval()

    /** Long-press recognized / small confirmations. */
    fun tick()
}
