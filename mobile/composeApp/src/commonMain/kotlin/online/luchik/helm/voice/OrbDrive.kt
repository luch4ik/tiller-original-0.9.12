package online.luchik.helm.voice

import kotlin.math.max

/**
 * Everything the shader orb needs per frame, already blended and smoothed.
 * The same behaviour table, taus and snap as [DotOrbEngine] — one set of
 * rules, two renderers — so a state change feels identical whether the orb
 * is drawn as a dot lattice or as a shader.
 */
class OrbFrameParams(
    val radius: Float, val tilt: Float, val breath: Float, val wave: Float,
    val ripIn: Float, val ripOut: Float, val scan: Float, val ring: Float,
    val depthInk: Float, val base: Float, val snap: Float, val spin: Float,
    val input: Float, val output: Float, val low: Float, val mid: Float,
    val high: Float, val inputLow: Float, val inputMid: Float, val inputHigh: Float,
    val time: Float,
)

/** Pure Kotlin, no Compose — driven by the same clock as the lattice engine and testable headless. */
class OrbDrive {
    private val weights = DoubleArray(OrbState.entries.size).also { it[OrbState.Idle.ordinal] = 1.0 }
    private var time = 0.0
    private var spin = 0.0
    private var snap = 0.0
    private val levels = DoubleArray(8)

    var state: OrbState = OrbState.Idle
        set(value) {
            if (value == OrbState.Interrupted && field != OrbState.Interrupted) snap = 1.0
            field = value
        }

    private inline fun blend(param: (Behaviour) -> Double): Double {
        var sum = 0.0
        for (i in weights.indices) sum += weights[i] * param(BEHAVIOURS[i])
        return sum
    }

    private fun Float?.orZero(fallback: Double): Double =
        if (this == null) fallback else if (isFinite()) coerceIn(0f, 1f).toDouble() else 0.0

    fun step(dt: Float, signal: OrbSignal): OrbFrameParams {
        val s = if (dt.isFinite()) dt.coerceIn(0f, 0.05f).toDouble() else 0.0
        time += s
        for (i in weights.indices) {
            weights[i] = follow(weights[i], if (i == state.ordinal) 1.0 else 0.0, s, STATE_BLEND_TAU, STATE_BLEND_TAU)
        }
        val total = weights.sum()
        for (i in weights.indices) weights[i] /= total
        val input = signal.input.orZero(0.0)
        val output = signal.output.orZero(0.0)
        val targets = doubleArrayOf(
            input, output,
            signal.low.orZero(output), signal.mid.orZero(output), signal.high.orZero(output),
            signal.inputLow.orZero(input), signal.inputMid.orZero(input), signal.inputHigh.orZero(input),
        )
        for (i in levels.indices) {
            val highBand = i == 4 || i == 7
            levels[i] = follow(levels[i], targets[i], s, if (highBand) HIGH_ATTACK else LEVEL_ATTACK, if (highBand) HIGH_RELEASE else LEVEL_RELEASE)
        }
        snap = max(0.0, snap - s / SNAP_SECONDS)
        spin += s * blend { it.spin }
        return OrbFrameParams(
            radius = blend { it.radius }.toFloat(), tilt = blend { it.tilt }.toFloat(),
            breath = blend { it.breath }.toFloat(), wave = blend { it.wave }.toFloat(),
            ripIn = blend { it.ripIn }.toFloat(), ripOut = blend { it.ripOut }.toFloat(),
            scan = blend { it.scan }.toFloat(), ring = blend { it.ring }.toFloat(),
            depthInk = blend { it.depthInk }.toFloat(), base = blend { it.base }.toFloat(),
            snap = snap.toFloat(), spin = spin.toFloat(),
            input = levels[0].toFloat(), output = levels[1].toFloat(), low = levels[2].toFloat(), mid = levels[3].toFloat(),
            high = levels[4].toFloat(), inputLow = levels[5].toFloat(), inputMid = levels[6].toFloat(), inputHigh = levels[7].toFloat(),
            time = time.toFloat(),
        )
    }
}
