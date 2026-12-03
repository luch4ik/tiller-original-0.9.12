package online.luchik.helm.voice

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin

/*
 * Tiller dot orb — the voice presence as one lattice of dots.
 *
 * A faithful port of the JS prototype (tiller-voice-dots-20260919/engine.js), which
 * was informed by — not copied from — thinking-orbs and voiceorbs (both MIT).
 *
 * The rules, in one place:
 *  - One REGULAR lattice of latitude rings. The dot count is fixed at construction;
 *    nothing is born and nothing dies — dots only move, resize and recolour.
 *  - Phase comes from the ring index and longitude, never from a per-dot hash, so
 *    motion reads as waves over a surface rather than as noise.
 *  - Tempo is constant. Audio scales the DEPTH of a gesture (how far a wavefront
 *    displaces, how much the shell swells, how bright a crest gets), never its speed.
 *  - Behaviours are blended by per-state weights that relax over 420 ms, so a state
 *    change is a cross-fade of the same dots, not a cut.
 *  - Radius, position and ink move together off one "crest" quantity.
 *
 * Pure Kotlin — no Compose or platform imports — so it runs unchanged in the desktop
 * JVM tests and can be checked against the prototype as golden vectors. The maths is
 * done in Double exactly as the JS did it; Float appears only at the API boundary.
 */

/** What the voice session is doing; drives the behaviour blend and the palette. */
enum class OrbState { Idle, Connecting, Listening, Thinking, Working, Speaking, Interrupted }

/** Palette family: accent-tinted mono (default), grey mono with accent on crests, or spectral warm/cool. */
enum class OrbVariant { Tint, Mono, Spectral }

/**
 * Raw 0..1 meter readings for one frame. [low], [mid] and [high] are analyser bands of
 * the output; a missing band falls back to [output], as in the prototype. The user's own
 * voice may come banded too ([inputLow], [inputMid], [inputHigh]), falling back to [input].
 */
data class OrbSignal(
    val input: Float = 0f,
    val output: Float = 0f,
    val low: Float? = null,
    val mid: Float? = null,
    val high: Float? = null,
    val inputLow: Float? = null,
    val inputMid: Float? = null,
    val inputHigh: Float? = null,
)

/** One dot to paint: centre and radius in engine pixels, 0..255 colour, 0..1 alpha. */
data class OrbDot(
    val x: Float,
    val y: Float,
    val r: Float,
    val red: Int,
    val green: Int,
    val blue: Int,
    val alpha: Float,
)

/**
 * One-pole smoothing of [value] toward [target] over [dt] seconds, with a separate time
 * constant for rising ([tauUp]) and falling ([tauDown]) — the attack/release behind every
 * level and every state weight.
 */
fun follow(value: Float, target: Float, dt: Float, tauUp: Float, tauDown: Float): Float =
    follow(value.toDouble(), target.toDouble(), dt.toDouble(), tauUp.toDouble(), tauDown.toDouble()).toFloat()

/** Double-precision [follow]; the engine runs on this one. */
fun follow(value: Double, target: Double, dt: Double, tauUp: Double, tauDown: Double): Double {
    val tau = if (target > value) tauUp else tauDown
    return value + (target - value) * (1 - exp(-dt / tau))
}

private const val TAU = 2.0 * PI

// ---- lattice: rings and dots-per-ring scale with the pixel size (compact = the 32 px glyph)
private const val RING_DENSITY = 0.092
private const val RING_DENSITY_COMPACT = 0.22
private const val LON_DENSITY = 0.25
private const val LON_DENSITY_COMPACT = 0.45

// ---- smoothing
internal const val STATE_BLEND_TAU = 0.42 // s — the cross-fade between behaviours
internal const val LEVEL_ATTACK = 0.03 // s — input, output, low and mid
internal const val LEVEL_RELEASE = 0.20
internal const val HIGH_ATTACK = 0.025 // s — the high bands are snappier
internal const val HIGH_RELEASE = 0.15
internal const val SNAP_SECONDS = 0.35 // the Interrupted snap decays linearly over this…
internal const val SNAP_CONTRACTION = 0.08 // …pulling the shell in by 8 % at its peak

// ---- geometry
private const val PERSPECTIVE_FAR = 0.72 // projection scale on the far side…
private const val PERSPECTIVE_RANGE = 0.36 // …growing by this much to the near side
internal const val BREATH_RATE = 1.5 // rad/s
private const val DOT_SCALE_REF_PX = 64.0 // dot radii scale as (size / 64) ^ 0.55
private const val DOT_SCALE_EXPONENT = 0.55
private const val MIN_DOT_RADIUS = 0.35 // px, so far dots never vanish

// ---- ring undulation (thinking): two slow sines phased by ring index
private const val WAVE_A_AMP = 0.62
private const val WAVE_A_RATE = 2.1
private const val WAVE_A_RING_PHASE = 0.52
private const val WAVE_B_AMP = 0.38
private const val WAVE_B_RATE = 1.27
private const val WAVE_B_RING_PHASE = 0.83

// ---- screen-radial wavefronts (inward while listening, outward while speaking)
private const val WAVEFRONT_SPEED = 3.1 // rad/s — constant tempo
private const val WAVEFRONT_K = 7.0 // radial wavenumber over the normalised distance
private const val CORE_START = 0.12 // crests fade to nothing inside this normalised radius…
private const val CORE_WIDTH = 0.3 // …and ramp to full over this much more

// ---- amplitude → depth of gesture: low = swell, mid = ripple, high = ink
private const val SWELL_PER_LOW = 0.14
private const val RIPPLE_OUT_BASE = 0.03
private const val RIPPLE_OUT_PER_MID = 0.18
private const val RIPPLE_IN_BASE = 0.035
private const val RIPPLE_IN_PER_INPUT = 0.20 // grown by the mid band of the user's voice
private const val CONTRACT_PER_INPUT = 0.10
private const val INK_PER_HIGH = 0.45
private const val INK_PER_INPUT_HIGH = 0.40 // the user's own highs brighten the listening shell

// ---- scan meridian (thinking): a moving band of brighter, bigger dots
private const val SCAN_RATE = 2.4
private const val SCAN_SPIN_FOLLOW = 0.6
private const val SCAN_WIDTH = 0.22

// ---- connecting: dots pulled onto a thin flat ring
private const val RING_SPIN = 1.4
private const val RING_TWIST_PER_LAT = 0.6
private const val RING_RADIUS = 0.55
private const val RING_SPREAD_PER_TONE = 0.12

// ---- dot size
private const val SIZE_BASE = 0.34
private const val SIZE_PER_DEPTH = 1.15
private const val SIZE_BASE_COMPACT = 0.7
private const val SIZE_PER_DEPTH_COMPACT = 1.3
private const val SIZE_PER_CREST = 1.0
private const val SIZE_PER_SCAN = 0.6
private const val SIZE_PER_SWELL = 0.32 // the low band fattens every dot a little while speaking…
private const val SIZE_PER_INPUT_LOW = 0.30 // …as does the low band of the user's voice while listening…
private const val SIZE_THIN = 0.42 // …while trough dots thin with the level

// ---- ink (0 deep .. 1 bright) and alpha
private const val INK_PER_CREST = 0.45
private const val INK_PER_SCAN = 0.5
private const val ALPHA_FLOOR = 0.10 // far dots dim to 10 %
private const val ALPHA_RANGE = 0.90
private const val ALPHA_EXPONENT = 1.6

// ---- spectral variant tints
private const val WARM_PER_HIGH = 0.35
private const val COOL_PER_INPUT = 0.30

/** The parameter table P: what each state asks of every dot, blended by state weight. */
internal class Behaviour(
    val radius: Double, // shell radius as a fraction of the half size
    val spin: Double, // Y-axis spin, rad/s
    val tilt: Double, // X-axis tilt, rad
    val breath: Double, // idle breathing amplitude
    val wave: Double, // ring undulation amplitude
    val ripIn: Double, // inward wavefronts
    val ripOut: Double, // outward wavefronts
    val scan: Double, // sweeping bright meridian
    val ring: Double, // pull onto the connecting ring
    val depthInk: Double, // how much the far side dims
    val base: Double, // base ink
)

internal val BEHAVIOURS: List<Behaviour> = OrbState.entries.map { state ->
    when (state) {
        // Idle rests a little smaller than every call state, so a call visibly wakes the orb.
        OrbState.Idle -> Behaviour(radius = 0.78, spin = 0.12, tilt = 0.34, breath = 0.03, wave = 0.0, ripIn = 0.0, ripOut = 0.0, scan = 0.0, ring = 0.0, depthInk = 0.7, base = 0.5)
        OrbState.Connecting -> Behaviour(radius = 0.70, spin = 0.9, tilt = 0.34, breath = 0.0, wave = 0.02, ripIn = 0.0, ripOut = 0.0, scan = 0.0, ring = 1.0, depthInk = 0.5, base = 0.55)
        OrbState.Listening -> Behaviour(radius = 0.80, spin = 0.10, tilt = 0.30, breath = 0.012, wave = 0.0, ripIn = 1.0, ripOut = 0.0, scan = 0.0, ring = 0.0, depthInk = 0.7, base = 0.55)
        OrbState.Thinking -> Behaviour(radius = 0.84, spin = 0.55, tilt = 0.42, breath = 0.0, wave = 0.045, ripIn = 0.0, ripOut = 0.0, scan = 1.0, ring = 0.0, depthInk = 0.75, base = 0.42)
        // Working = the workspace assistant is running a tool call: a fast, tilted spin with the scan band,
        // soft outward pulses and a hint of the connecting ring — visibly busy, never grey and still.
        OrbState.Working -> Behaviour(radius = 0.82, spin = 1.3, tilt = 0.5, breath = 0.0, wave = 0.05, ripIn = 0.0, ripOut = 0.5, scan = 1.0, ring = 0.18, depthInk = 0.75, base = 0.5)
        // A slightly smaller resting shell buys the deeper swell room: full output still reaches the same rim.
        OrbState.Speaking -> Behaviour(radius = 0.82, spin = 0.16, tilt = 0.30, breath = 0.0, wave = 0.012, ripIn = 0.0, ripOut = 1.0, scan = 0.0, ring = 0.0, depthInk = 0.7, base = 0.6)
        OrbState.Interrupted -> Behaviour(radius = 0.76, spin = 0.10, tilt = 0.30, breath = 0.0, wave = 0.0, ripIn = 0.6, ripOut = 0.0, scan = 0.0, ring = 0.0, depthInk = 0.6, base = 0.7)
    }
}

private class Rgb(val r: Double, val g: Double, val b: Double) {
    operator fun plus(o: Rgb) = Rgb(r + o.r, g + o.g, b + o.b)
    operator fun times(k: Double) = Rgb(r * k, g * k, b * k)
}

private fun mix(a: Rgb, b: Rgb, m: Double) = Rgb(a.r + (b.r - a.r) * m, a.g + (b.g - a.g) * m, a.b + (b.b - a.b) * m)

private fun rgb(packed: Int) = Rgb(((packed shr 16) and 0xFF).toDouble(), ((packed shr 8) and 0xFF).toDouble(), (packed and 0xFF).toDouble())

private val BLACK = Rgb(0.0, 0.0, 0.0)
private val WHITE = Rgb(255.0, 255.0, 255.0)
private val GREY = Rgb(194.0, 194.0, 202.0) // #c2c2ca — Palette.Lavender
private val LISTEN_DEEP_TINT = Rgb(140.0, 180.0, 255.0)
private val LISTEN_BRIGHT_TINT = Rgb(200.0, 220.0, 255.0)
private val WARM = Rgb(255.0, 196.0, 170.0)
private val COOL = Rgb(150.0, 190.0, 255.0)

/** A state's [deep] and [bright] ends; every dot's ink interpolates between them. */
private class Shade(val deep: Rgb, val bright: Rgb)

/** Accent-tinted monochrome per state: the state shifts the tint, it never hue-cycles. */
private fun palette(accent: Rgb): List<Shade> = OrbState.entries.map { state ->
    when (state) {
        OrbState.Idle -> Shade(mix(BLACK, accent, 0.42), mix(accent, WHITE, 0.15))
        OrbState.Connecting -> Shade(mix(BLACK, accent, 0.30), mix(accent, WHITE, 0.05))
        OrbState.Listening -> Shade(
            mix(BLACK, mix(accent, LISTEN_DEEP_TINT, 0.45), 0.55),
            mix(mix(accent, LISTEN_BRIGHT_TINT, 0.5), WHITE, 0.55),
        )
        OrbState.Thinking -> Shade(mix(BLACK, GREY, 0.45), GREY)
        OrbState.Working -> Shade(mix(BLACK, accent, 0.5), mix(accent, WHITE, 0.45))
        OrbState.Speaking -> Shade(mix(BLACK, accent, 0.62), mix(accent, WHITE, 0.78))
        OrbState.Interrupted -> Shade(mix(BLACK, accent, 0.35), mix(accent, WHITE, 0.2))
    }
}

private fun paletteFor(variant: OrbVariant, accent: Rgb): List<Shade> = when (variant) {
    OrbVariant.Tint, OrbVariant.Spectral -> palette(accent)
    // Mono is the grey palette throughout; the user's accent survives only on listening crests.
    OrbVariant.Mono -> palette(GREY).toMutableList().also { shades ->
        shades[OrbState.Speaking.ordinal] = Shade(mix(BLACK, GREY, 0.55), mix(GREY, WHITE, 0.6))
        shades[OrbState.Working.ordinal] = Shade(mix(BLACK, GREY, 0.5), mix(GREY, WHITE, 0.5))
        shades[OrbState.Listening.ordinal] = Shade(shades[OrbState.Listening.ordinal].deep, mix(accent, WHITE, 0.35))
    }
}

/** One lattice point on the unit sphere plus the per-ring data the behaviours key off. */
private class LatticePoint(
    val x: Double,
    val y: Double,
    val z: Double,
    val ring: Int, // ring index — the only per-dot phase source, never a hash
    val u: Double, // ring index normalised 0..1, south pole to north
    val lon: Double, // longitude, rad
    val tone: Double, // 0..1 spread, used only to fan the connecting ring out
)

/** Regular latitude rings; dots per ring follow the ring's circumference, the poles keep one. */
private fun lattice(rings: Int, lonDensity: Int): List<LatticePoint> {
    val points = ArrayList<LatticePoint>()
    for (ri in 0..rings) {
        val lat = -PI / 2 + ri.toDouble() / rings * PI
        val cosLat = cos(lat)
        val sinLat = sin(lat)
        val count = max(1, (abs(cosLat) * lonDensity).roundToInt())
        for (j in 0 until count) {
            val lon = j.toDouble() / count * TAU
            points += LatticePoint(
                x = cosLat * cos(lon),
                y = sinLat,
                z = cosLat * sin(lon),
                ring = ri,
                u = ri.toDouble() / rings,
                lon = lon,
                tone = (ri * 0.618 + j * 0.377) % 1,
            )
        }
    }
    return points
}

/** Per-frame scratch for one lattice point; reused every frame, never reallocated. */
private class Projected(val point: LatticePoint) {
    var x = 0.0
    var y = 0.0
    var z = 0.0
    var r = 0.0
    var ink = 0.0
}

/** Positive lobe of sine cubed: a sharp crest and a long flat trough — the wavefront profile. */
private fun pulse3(x: Double): Double {
    val s = sin(x)
    return if (s <= 0) 0.0 else s * s * s
}

/** Meter values are 0..1 raw; a NaN or infinite reading counts as silence rather than poisoning the smoothers. */
private fun Float.finiteOrZero(): Double = if (isFinite()) coerceIn(0f, 1f).toDouble() else 0.0

/**
 * The orb. [size] is the square canvas in pixels; [compact] is the composer glyph
 * (denser lattice, bigger dots); [accentRgb] is the user's accent as 0xRRGGBB.
 * [rings] and [lonDensity] override the size-derived lattice for tests and previews.
 */
class DotOrbEngine(
    val size: Float,
    val compact: Boolean = false,
    val variant: OrbVariant = OrbVariant.Tint,
    accentRgb: Int,
    rings: Int? = null,
    lonDensity: Int? = null,
) {
    /** Latitude ring count; the lattice has this many + 1 rings including both poles. */
    val rings: Int = (rings ?: (size.toDouble() * if (compact) RING_DENSITY_COMPACT else RING_DENSITY).roundToInt()).coerceAtLeast(1)

    /** Dots on the equator; every other ring carries |cos lat| of this. */
    val lonDensity: Int = (lonDensity ?: (size.toDouble() * if (compact) LON_DENSITY_COMPACT else LON_DENSITY).roundToInt()).coerceAtLeast(1)

    private val points = lattice(this.rings, this.lonDensity)
    private val projected = Array(points.size) { Projected(points[it]) }
    private val shades = paletteFor(variant, rgb(accentRgb))
    private val farToNear = Comparator<Projected> { a, b -> a.z.compareTo(b.z) }

    private val half = size / 2.0
    private val dotScale = (size / DOT_SCALE_REF_PX).pow(DOT_SCALE_EXPONENT)

    // State weights start fully idle and relax toward whichever state is current.
    private val weights = DoubleArray(OrbState.entries.size).also { it[OrbState.Idle.ordinal] = 1.0 }
    private var time = 0.0 // seconds
    private var spin = 0.0 // accumulated Y rotation, rad
    private var inputLevel = 0.0
    private var outputLevel = 0.0 // smoothed like the prototype; the draw pass consumes the bands
    private var lowLevel = 0.0
    private var midLevel = 0.0
    private var highLevel = 0.0
    private var inputLowLevel = 0.0 // bands of the user's voice, smoothed like the output bands
    private var inputMidLevel = 0.0
    private var inputHighLevel = 0.0
    private var snap = 0.0 // 1 right after an interruption, decaying to 0

    /** Number of dots — fixed for the life of the engine. */
    val dotCount: Int get() = points.size

    /** Current state. Setting Interrupted also fires the snap, exactly like the prototype's set(). */
    var state: OrbState = OrbState.Idle
        set(value) {
            if (value == OrbState.Interrupted) snap = 1.0
            field = value
        }

    /** The last computed frame, sorted far → near so painting in order gives the right overlap. */
    var frame: List<OrbDot> = emptyList()
        private set

    init {
        // A valid frame before the first step — identical to the prototype after step(0).
        render()
    }

    /** Advance the clock by [dt] seconds with this frame's meter readings, then recompute [frame]. */
    fun step(dt: Float, signal: OrbSignal) {
        val seconds = if (dt.isFinite()) dt.coerceIn(0f, .05f).toDouble() else 0.0
        time += seconds
        // Every weight relaxes toward 1 (the current state) or 0 with the one tau, then the set is renormalised.
        for (i in weights.indices) {
            weights[i] = follow(weights[i], if (i == state.ordinal) 1.0 else 0.0, seconds, STATE_BLEND_TAU, STATE_BLEND_TAU)
        }
        val total = weights.sum()
        for (i in weights.indices) weights[i] /= total
        // Levels: fast attack, slow release. Bands default to the output level when the analyser gives none.
        val input = signal.input.finiteOrZero()
        val output = signal.output.finiteOrZero()
        inputLevel = follow(inputLevel, input, seconds, LEVEL_ATTACK, LEVEL_RELEASE)
        outputLevel = follow(outputLevel, output, seconds, LEVEL_ATTACK, LEVEL_RELEASE)
        lowLevel = follow(lowLevel, signal.low?.finiteOrZero() ?: output, seconds, LEVEL_ATTACK, LEVEL_RELEASE)
        midLevel = follow(midLevel, signal.mid?.finiteOrZero() ?: output, seconds, LEVEL_ATTACK, LEVEL_RELEASE)
        highLevel = follow(highLevel, signal.high?.finiteOrZero() ?: output, seconds, HIGH_ATTACK, HIGH_RELEASE)
        inputLowLevel = follow(inputLowLevel, signal.inputLow?.finiteOrZero() ?: input, seconds, LEVEL_ATTACK, LEVEL_RELEASE)
        inputMidLevel = follow(inputMidLevel, signal.inputMid?.finiteOrZero() ?: input, seconds, LEVEL_ATTACK, LEVEL_RELEASE)
        inputHighLevel = follow(inputHighLevel, signal.inputHigh?.finiteOrZero() ?: input, seconds, HIGH_ATTACK, HIGH_RELEASE)
        snap = max(0.0, snap - seconds / SNAP_SECONDS)
        // Tempo is constant: the spin advances by the blended rate, never by the level.
        spin += seconds * blend { it.spin }
        render()
    }

    /** The state-weighted value of one behaviour parameter. */
    private inline fun blend(param: (Behaviour) -> Double): Double {
        var sum = 0.0
        for (i in weights.indices) sum += weights[i] * param(BEHAVIOURS[i])
        return sum
    }

    /** Project every lattice point at the current time, sort by depth, then colour. */
    private fun render() {
        val shellRadius = half * blend { it.radius }
        val tilt = blend { it.tilt }
        val breath = blend { it.breath } * sin(time * BREATH_RATE)
        val ripIn = blend { it.ripIn }
        val ripOut = blend { it.ripOut }
        val waveAmp = blend { it.wave }
        val scan = blend { it.scan }
        val ring = blend { it.ring }
        val depthInk = blend { it.depthInk }
        val baseInk = blend { it.base }

        // Amplitude sets the depth of each gesture: low swells the shell, mid rides the ripple, high brightens.
        val swellOut = SWELL_PER_LOW * lowLevel * ripOut
        val rippleOut = (RIPPLE_OUT_BASE + RIPPLE_OUT_PER_MID * midLevel) * ripOut
        val rippleIn = (RIPPLE_IN_BASE + RIPPLE_IN_PER_INPUT * inputMidLevel) * ripIn
        val contract = CONTRACT_PER_INPUT * inputLevel * ripIn
        val inkHigh = INK_PER_HIGH * highLevel * ripOut + INK_PER_INPUT_HIGH * inputHighLevel * ripIn
        val shellScale = 1 + swellOut - contract - SNAP_CONTRACTION * snap + breath
        val thin = SIZE_THIN * (ripIn * inputMidLevel + ripOut * midLevel)
        val fatten = SIZE_PER_SWELL * lowLevel * ripOut + SIZE_PER_INPUT_LOW * inputLowLevel * ripIn

        val cosSpin = cos(spin)
        val sinSpin = sin(spin)
        val cosTilt = cos(tilt)
        val sinTilt = sin(tilt)

        for (dot in projected) {
            val p = dot.point
            // Ring undulation (thinking): phase from the ring index, never a hash.
            val wave = if (waveAmp != 0.0) {
                WAVE_A_AMP * sin(time * WAVE_A_RATE - p.ring * WAVE_A_RING_PHASE) +
                    WAVE_B_AMP * sin(time * WAVE_B_RATE + p.ring * WAVE_B_RING_PHASE)
            } else {
                0.0
            }
            val radius = shellRadius * shellScale * (1 + waveAmp * wave)
            // Rotate: spin about Y, then tilt about X.
            val x1 = p.x * cosSpin - p.z * sinSpin
            val z1 = p.x * sinSpin + p.z * cosSpin
            val y1 = p.y * cosTilt - z1 * sinTilt
            val z2 = p.y * sinTilt + z1 * cosTilt
            val depth = (z2 + 1) / 2 // 0 far .. 1 near
            val perspective = PERSPECTIVE_FAR + depth * PERSPECTIVE_RANGE
            var x = half + x1 * radius * perspective
            var y = half + y1 * radius * perspective

            // Screen-radial wavefronts: inward while listening, outward while speaking.
            val dx = x - half
            val dy = y - half
            val dist = hypot(dx, dy)
            val distN = dist / half
            var crest = 0.0
            if (ripIn > 0.0 || ripOut > 0.0) {
                val inward = pulse3(time * WAVEFRONT_SPEED + distN * WAVEFRONT_K)
                val outward = pulse3(time * WAVEFRONT_SPEED - distN * WAVEFRONT_K)
                // Displacement as a fraction of the distance from the centre.
                val displacement = -(rippleIn * inward) * ripIn + (rippleOut * outward) * ripOut
                crest = max(inward * ripIn, outward * ripOut)
                if (dist > 1e-6) {
                    x = half + dx * (1 + displacement)
                    y = half + dy * (1 + displacement)
                }
            }

            // Scan meridian (thinking): a moving band of brighter, bigger dots on the near side.
            var scanHit = 0.0
            if (scan > 0.0) {
                val a = ((p.lon + spin * SCAN_SPIN_FOLLOW) - time * SCAN_RATE) % TAU
                val dd = min(abs(a), TAU - abs(a))
                scanHit = exp(-dd * dd / SCAN_WIDTH) * max(0.0, z2) * scan
            }

            // Connecting: dots pulled onto a thin flat ring.
            if (ring > 0.0) {
                val angle = p.lon + spin * RING_SPIN + p.u * RING_TWIST_PER_LAT
                val spread = RING_RADIUS + RING_SPREAD_PER_TONE * p.tone
                val ringX = half + cos(angle) * half * spread
                val ringY = half + sin(angle) * half * spread
                x += (ringX - x) * ring
                y += (ringY - y) * ring
            }

            // Crests fade out in the disc's centre, where radial waves would only jitter.
            val core = min(1.0, max(0.0, (distN - CORE_START) / CORE_WIDTH))
            crest *= core

            // Size: depth carries most; crests and the scan fatten, the level thins the troughs.
            val baseSize = if (compact) SIZE_BASE_COMPACT + SIZE_PER_DEPTH_COMPACT * depth else SIZE_BASE + SIZE_PER_DEPTH * depth
            dot.r = baseSize * dotScale * (1 + SIZE_PER_CREST * crest + SIZE_PER_SCAN * scanHit + fatten - thin * (1 - crest))
            // Ink 0 deep .. 1 bright: depth carries most; crest, scan and the high band brighten.
            val ink = baseInk * (1 - depthInk * (1 - depth)) + INK_PER_CREST * crest + INK_PER_SCAN * scanHit * depth + inkHigh * (0.5 + 0.5 * crest)
            dot.x = x
            dot.y = y
            dot.z = z2
            dot.ink = min(1.0, ink)
        }

        // Paint far → near. A fresh stable sort each frame keeps lattice order for ties, as the prototype does.
        val ordered = projected.sortedWith(farToNear)

        // The palette blends by the same state weights as the behaviours.
        var deep = BLACK
        var bright = BLACK
        for (i in weights.indices) {
            deep += shades[i].deep * weights[i]
            bright += shades[i].bright * weights[i]
        }

        frame = ordered.map { dot ->
            var colour = mix(deep, bright, dot.ink)
            if (variant == OrbVariant.Spectral) {
                // Spectral: speech crests lean warm, listening troughs lean cool.
                colour = mix(colour, WARM, WARM_PER_HIGH * highLevel * ripOut * dot.ink)
                colour = mix(colour, COOL, COOL_PER_INPUT * inputLevel * ripIn * (1 - dot.ink))
            }
            // Far dots dim to 10 %; the clamp guards a -0.0000…1 from rotation rounding.
            val alpha = ALPHA_FLOOR + ALPHA_RANGE * ((dot.z + 1) / 2).coerceIn(0.0, 1.0).pow(ALPHA_EXPONENT)
            OrbDot(
                x = dot.x.toFloat(),
                y = dot.y.toFloat(),
                r = max(MIN_DOT_RADIUS, dot.r).toFloat(),
                red = colour.r.toInt(),
                green = colour.g.toInt(),
                blue = colour.b.toInt(),
                alpha = alpha.toFloat(),
            )
        }
    }
}
