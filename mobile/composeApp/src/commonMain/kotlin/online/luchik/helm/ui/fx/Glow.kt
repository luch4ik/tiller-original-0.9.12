package online.luchik.helm.ui.fx

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * What lights the room's glow (owner, 2026-09-20 00:3x: "make home glow
 * re-light on interactions — leaving, drawer, typing, response, waiting,
 * tools — make micro interactions feel alive").
 *
 * The glow has a resting level — [HOME] on the gate and the empty home, a low
 * [EMBER] behind a conversation — and re-lights above it on events: a pulse
 * with a quick attack and an ease-out decay, keystroke ticks that stack into
 * a shimmer while typing, and a slow breath while a turn is running. The root
 * ([Backdrop]) turns this into `BackdropField.presence` each frame and stops
 * its clock the moment nothing is moving, so a quiet screen costs nothing.
 * Reduce-motion keeps the resting level only.
 */
object Glow {
    const val HOME = 1f
    const val EMBER = 0.32f
    /**
     * Headroom above [HOME]: the home rests at full, so its re-lights brighten *past* the resting glow —
     * scaled into this room so a send still reads stronger than a keystroke (2026-09-20 review: with
     * `level` clamped at 1 every re-light on the gate/empty home was clipped to nothing).
     */
    const val HOME_HEADROOM = 0.3f
    /** The highest presence the shader is ever asked for. */
    const val MAX = HOME + HOME_HEADROOM

    /** The resting level for the current screen; set by the surfaces that hold the glow. */
    var base by mutableStateOf(HOME)
    /** A turn is running: the glow breathes slowly until it ends. */
    var breathing by mutableStateOf(false)
    /** Bumped by every event so the root's loop wakes up. */
    var wake by mutableIntStateOf(0)
        private set

    private var pulsePeak = 0f
    private var pulseAt = 0L
    private var pulseDecayNs = 900_000_000L
    private var typingPeak = 0f
    private var typingAt = 0L
    private const val TYPING_DECAY_NS = 600_000_000L
    private var now = 0L
    /**
     * A stamp meaning "the next frame": events arrive while the root's loop is parked and [now] is
     * stale by however long the screen was quiet — stamping them with it made every pulse after an
     * idle second decay before its first frame (2026-09-20 review). [clock] resolves the stamp.
     */
    private const val PENDING = -1L
    /** Whether the root's loop is feeding [clock] every frame; false once it has parked. */
    private var live = false
    /** Where an event landing right now should be stamped: this frame if the loop is live, else the next one. */
    private val stamp: Long get() = if (live) now else PENDING

    /** Live voice levels 0..1: the person's microphone and the assistant's speech. */
    class VoiceLevels(val input: Float, val output: Float)
    private var voiceSource: (() -> VoiceLevels)? = null
    private var voiceLift = 0f
    private var lastClock = 0L
    private const val VOICE_ATTACK_S = 0.06f
    private const val VOICE_RELEASE_S = 0.3f

    /**
     * A realtime voice call (owner, 2026-09-20: "remove orb, make the glow home react to realtime
     * voice"): while [source] is set the glow follows the voices every frame — the assistant's speech
     * lifts it most, the person's own voice a little — with a quick attack and a ~300 ms release; pass
     * null when the call ends and it lets go. Reduce-motion keeps the resting level.
     */
    fun voice(source: (() -> VoiceLevels)?) {
        voiceSource = if (online.luchik.helm.ui.Motion.reduced) null else source
        wake++
    }
    /** A call is feeding the glow. */
    val voiceActive: Boolean get() = voiceSource != null

    /** Feed the clock (frame nanos) before reading [level] or [animating]. */
    fun clock(nanos: Long) {
        val dt = if (lastClock > 0L && nanos > lastClock) ((nanos - lastClock) / 1e9f).coerceAtMost(0.1f) else 1f / 60f
        lastClock = nanos
        now = nanos
        live = true
        if (pulseAt == PENDING) pulseAt = nanos
        if (typingAt == PENDING) typingAt = nanos
        // The voice follows its meter with a fast attack and a slower release, so speech reads as light.
        val target = voiceSource?.invoke()?.let { (0.9f * it.output + 0.45f * it.input).coerceIn(0f, 1f) } ?: 0f
        voiceLift += (target - voiceLift) * (1f - exp(-dt / if (target > voiceLift) VOICE_ATTACK_S else VOICE_RELEASE_S))
        if (target <= 0f && voiceLift < 0.004f) voiceLift = 0f
    }

    /** The root's loop has stopped: [now] will be stale until the next [clock], so events wait for it. */
    fun parked() { live = false }

    private fun decay(peak: Float, at: Long, decayNs: Long): Float {
        if (peak <= 0f) return 0f
        if (at == PENDING || now <= 0L) return peak
        val k = ((now - at).toFloat() / decayNs).coerceIn(0f, 1f)
        return peak * (1f - k) * (1f - k)
    }

    /** One re-light: the glow jumps toward [strength] above its rest and eases back over [decayMs]. */
    fun pulse(strength: Float, decayMs: Int = 900) {
        if (online.luchik.helm.ui.Motion.reduced) return
        pulsePeak = max(decay(pulsePeak, pulseAt, pulseDecayNs), strength)
        pulseAt = stamp
        pulseDecayNs = decayMs * 1_000_000L
        wake++
    }

    /** A keystroke: a small lift that stacks a little while typing and dies within a second of the last key. */
    fun tick() {
        if (online.luchik.helm.ui.Motion.reduced) return
        typingPeak = min(decay(typingPeak, typingAt, TYPING_DECAY_NS) + 0.12f, 0.35f)
        typingAt = stamp
        wake++
    }

    /** A turn started or ended: breathe while it runs, and mark both moments. */
    fun running(active: Boolean) {
        if (breathing == active) return
        breathing = active && !online.luchik.helm.ui.Motion.reduced
        pulse(if (active) 0.9f else 0.7f)
    }

    /**
     * Only slow, steady motion is running — the breath or a voice follow — with no pulse or keystroke
     * decaying. The root updates presence at 30 Hz then: a 2.6 s sine or a 300 ms release does not need
     * 120 frames a second of full-screen shader (2026-09-20 review: a running turn rendered 1110 frames in
     * 9 s), while a pulse's attack and decay keep every frame.
     */
    val steady: Boolean
        get() = (breathing || voiceSource != null || voiceLift > 0f) &&
            decay(pulsePeak, pulseAt, pulseDecayNs) <= 0.004f && decay(typingPeak, typingAt, TYPING_DECAY_NS) <= 0.004f

    /** Whether anything above the resting level is still moving. */
    val animating: Boolean
        get() = breathing || voiceSource != null || voiceLift > 0f ||
            decay(pulsePeak, pulseAt, pulseDecayNs) > 0.004f || decay(typingPeak, typingAt, TYPING_DECAY_NS) > 0.004f

    /**
     * The target presence right now, 0..[MAX]. Behind a conversation the lift rides on [EMBER] up to
     * full; on the home, which already rests at full, it is scaled into [HOME_HEADROOM] above it.
     */
    fun level(): Float {
        val breath = if (breathing) 0.12f + 0.12f * sin(now / 1e9 * 2.0 * PI / 2.6).toFloat() else 0f
        val lift = decay(pulsePeak, pulseAt, pulseDecayNs) + decay(typingPeak, typingAt, TYPING_DECAY_NS) + breath + voiceLift
        val room = if (base >= HOME) HOME_HEADROOM else 1f
        return (base + lift * room).coerceIn(0f, MAX)
    }
}
