package online.luchik.helm.voice

import kotlin.math.abs
import kotlin.math.hypot
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * The engine against the JS prototype (tiller-voice-dots-20260919/engine.js).
 * Golden numbers come from the web engine (web/src/lib/dotOrb.ts, the prototype's successor)
 * running under node: accent #bbaaff, size 240, dt = 1/60, 60 steps per second. Regenerate with
 * ~/tmp/tiller-voice-qa/golden.ts whenever a behaviour constant changes.
 */
class DotOrbEngineTest {
    private val accent = 0xBBAAFF // the prototype's default '#bbaaff'
    private val dt = 1f / 60f
    private val size = 240f
    private val centre = size / 2

    private fun engine(size: Float = this.size, compact: Boolean = false, variant: OrbVariant = OrbVariant.Tint) =
        DotOrbEngine(size = size, compact = compact, variant = variant, accentRgb = accent)

    /** Like the prototype's settle(): set the state, then run [seconds] at 60 Hz with one signal. */
    private fun DotOrbEngine.settle(state: OrbState, seconds: Float, signal: OrbSignal = OrbSignal()): List<OrbDot> {
        this.state = state
        repeat((seconds * 60).toInt()) { step(dt, signal) }
        return frame
    }

    private fun List<OrbDot>.meanRadius() = sumOf { it.r.toDouble() } / size
    private fun List<OrbDot>.meanDistance() = sumOf { hypot((it.x - centre).toDouble(), (it.y - centre).toDouble()) } / size

    /** Positions and radii to a thousandth of a pixel, colours to one step (truncation edge), alpha to the prototype's 3 decimals. */
    private fun assertDot(expected: OrbDot, actual: OrbDot, what: String) {
        assertTrue(abs(expected.x - actual.x) < 1e-3f, "$what x: ${actual.x} vs ${expected.x}")
        assertTrue(abs(expected.y - actual.y) < 1e-3f, "$what y: ${actual.y} vs ${expected.y}")
        assertTrue(abs(expected.r - actual.r) < 1e-3f, "$what r: ${actual.r} vs ${expected.r}")
        assertTrue(abs(expected.red - actual.red) <= 1, "$what red: ${actual.red} vs ${expected.red}")
        assertTrue(abs(expected.green - actual.green) <= 1, "$what green: ${actual.green} vs ${expected.green}")
        assertTrue(abs(expected.blue - actual.blue) <= 1, "$what blue: ${actual.blue} vs ${expected.blue}")
        assertTrue(abs(expected.alpha - actual.alpha) < 1e-3f, "$what alpha: ${actual.alpha} vs ${expected.alpha}")
    }

    @Test fun latticeIsRegularAndConstant() {
        val orb = engine()
        // 23 latitude rings of up to 60 dots: 840 at 240 px, exactly what the prototype builds.
        // (The README's "~550" is an under-estimate of its own formula: 23 x 60 x 2/pi.)
        assertEquals(840, orb.dotCount)
        assertEquals(840, orb.frame.size, "a frame exists before the first step")
        assertEquals(64, engine(32f, compact = true).dotCount, "the composer glyph")
        for (state in OrbState.entries) {
            assertEquals(840, engine().settle(state, 1f).size, "$state keeps every dot")
        }
        repeat(200) { orb.step(dt, OrbSignal(input = .7f, output = .4f)) }
        assertEquals(840, orb.dotCount)
        assertEquals(840, orb.frame.size)
        // Overrides: rings 0..4 at lonDensity 8 -> 1 + 6 + 8 + 6 + 1; the poles keep one dot each.
        assertEquals(22, DotOrbEngine(size = 100f, accentRgb = accent, rings = 4, lonDensity = 8).dotCount)
    }

    @Test fun followAttacksFasterThanItReleases() {
        val step = .05f
        val risen = follow(0f, 1f, step, .045f, .24f)
        val fallen = 1f - follow(1f, 0f, step, .045f, .24f)
        assertTrue(risen > fallen, "rise $risen should beat fall $fallen")
        assertTrue(risen > .6f && risen < .7f, "45 ms attack after 50 ms: $risen")
        assertTrue(fallen > .18f && fallen < .2f, "240 ms release after 50 ms: $fallen")
        assertEquals(.3f, follow(.3f, 1f, 0f, .045f, .24f), "dt = 0 leaves the value alone")
        assertTrue(abs(follow(0f, 1f, 10f, .045f, .24f) - 1f) < 1e-4f, "converges")
    }

    @Test fun speakingDivergesFromIdleAfterThreeSeconds() {
        val idle = engine().settle(OrbState.Idle, 3f)
        val speaking = engine().settle(OrbState.Speaking, 3f, OrbSignal(output = .6f))
        assertNotEquals(idle, speaking)
        assertTrue(idle.zip(speaking).any { (a, b) -> abs(a.x - b.x) > .5f }, "dots moved")
        assertTrue(idle.zip(speaking).any { (a, b) -> a.red != b.red || a.green != b.green || a.blue != b.blue }, "palette shifted")
    }

    @Test fun speakingLevelSwellsTheShellAndFattensCrests() {
        val quiet = engine().settle(OrbState.Speaking, 3f, OrbSignal(output = 0f))
        val loud = engine().settle(OrbState.Speaking, 3f, OrbSignal(output = 1f))
        // Low band swells the shell: every dot sits further out (prototype: 82.3 px vs 74.7 px).
        assertTrue(loud.meanDistance() > quiet.meanDistance() * 1.05, "swell ${loud.meanDistance()} vs ${quiet.meanDistance()}")
        // Mid band fattens crest dots and thins the troughs.
        assertTrue(loud.maxOf { it.r } > quiet.maxOf { it.r }, "crests fatten")
        assertTrue(loud.minOf { it.r } < quiet.minOf { it.r }, "troughs thin")
        // Troughs outnumber crests, so the MEAN dot radius falls with level (prototype: 1.75 vs 1.93) —
        // size is spent on contrast, the level reads as space and brightness. Pinned so nobody "fixes" it.
        assertTrue(loud.meanRadius() < quiet.meanRadius(), "mean radius ${loud.meanRadius()} vs ${quiet.meanRadius()}")
    }

    @Test fun listeningLevelContractsTheShell() {
        val quiet = engine().settle(OrbState.Listening, 3f)
        val loud = engine().settle(OrbState.Listening, 3f, OrbSignal(input = 1f))
        // Contract + inward wavefronts: prototype 57.7 px vs 65.6 px.
        assertTrue(loud.meanDistance() < quiet.meanDistance() * .95, "contract ${loud.meanDistance()} vs ${quiet.meanDistance()}")
    }

    @Test fun interruptedSnapsInwardOnTheFrameItIsSet() {
        val orb = engine()
        val before = orb.settle(OrbState.Listening, 2f).meanDistance()
        val after = orb.settle(OrbState.Interrupted, dt).meanDistance()
        assertTrue(after < before * .95, "snap $before -> $after")
        // Setting Interrupted again re-arms the snap, like the prototype's set().
        orb.settle(OrbState.Interrupted, 1f)
        val settled = orb.frame.meanDistance()
        assertTrue(orb.settle(OrbState.Interrupted, dt).meanDistance() < settled * .97)
    }

    @Test fun idleIgnoresTheMeter() {
        val quiet = engine().settle(OrbState.Idle, 2f)
        val loud = engine().settle(OrbState.Idle, 2f, OrbSignal(input = 1f, output = 1f))
        assertEquals(quiet, loud)
    }

    @Test fun dotsStayInsideTheCanvas() {
        // Every state, silent and at half level, for five seconds — centre and radius inside the square.
        // (Full-scale sustained output in Speaking is allowed to overshoot the box, as in the prototype.)
        for (state in OrbState.entries) for (level in listOf(0f, .5f)) {
            val orb = engine()
            orb.state = state
            repeat(300) {
                orb.step(dt, OrbSignal(input = level, output = level))
                for (dot in orb.frame) {
                    assertTrue(dot.x - dot.r >= 0f && dot.x + dot.r <= size, "$state @$level x=${dot.x} r=${dot.r}")
                    assertTrue(dot.y - dot.r >= 0f && dot.y + dot.r <= size, "$state @$level y=${dot.y} r=${dot.r}")
                    assertTrue(dot.r >= .35f, "minimum radius")
                    assertTrue(dot.alpha >= .1f && dot.alpha <= 1f, "alpha ${dot.alpha}")
                    assertTrue(dot.red in 0..255 && dot.green in 0..255 && dot.blue in 0..255, "colour")
                }
            }
        }
    }

    @Test fun deterministicForIdenticalInputs() {
        val a = engine()
        val b = engine()
        assertEquals(a.frame, b.frame)
        val script = listOf(OrbState.Connecting, OrbState.Listening, OrbState.Thinking, OrbState.Speaking, OrbState.Interrupted, OrbState.Listening)
        for ((i, state) in script.withIndex()) {
            a.state = state
            b.state = state
            repeat(40) { n ->
                val signal = OrbSignal(input = (n % 7) / 7f, output = (n % 5) / 5f, high = if (i % 2 == 0) (n % 3) / 3f else null)
                a.step(dt, signal)
                b.step(dt, signal)
                assertEquals(a.frame, b.frame)
            }
        }
    }

    // ---- golden vectors from the prototype (first = farthest dot, last = nearest, after z-sort)

    @Test fun matchesPrototypeIdle() {
        val orb = engine()
        orb.step(dt, OrbSignal())
        assertDot(OrbDot(116.62359f, 123.64022f, 0.70661338f, 96, 88, 129, 0.100f), orb.frame.first(), "idle first")
        assertDot(OrbDot(125.05890f, 114.54583f, 3.0792792f, 137, 127, 180, 0.998f), orb.frame.last(), "idle last")
    }

    @Test fun matchesPrototypeSpeakingAcrossVariants() {
        val tint = engine().settle(OrbState.Speaking, 3f, OrbSignal(output = 1f))
        assertDot(OrbDot(118.13296f, 121.16632f, 0.63349933f, 166, 158, 197, 0.100f), tint.first(), "tint first")
        assertDot(OrbDot(122.80222f, 118.24949f, 2.7741033f, 218, 213, 238, 1.000f), tint.last(), "tint last")
        // Mono and spectral share the geometry and change only the colour.
        val mono = engine(variant = OrbVariant.Mono).settle(OrbState.Speaking, 3f, OrbSignal(output = 1f))
        assertDot(OrbDot(118.13296f, 121.16632f, 0.63349933f, 156, 156, 160, 0.100f), mono.first(), "mono first")
        assertDot(OrbDot(122.80222f, 118.24949f, 2.7741033f, 208, 208, 212, 1.000f), mono.last(), "mono last")
        val spectral = engine(variant = OrbVariant.Spectral).settle(OrbState.Speaking, 3f, OrbSignal(output = 1f))
        assertDot(OrbDot(118.13296f, 121.16632f, 0.63349933f, 178, 163, 193, 0.100f), spectral.first(), "spectral first")
        assertDot(OrbDot(122.80222f, 118.24949f, 2.7741033f, 228, 208, 218, 1.000f), spectral.last(), "spectral last")
    }

    @Test fun matchesPrototypeListeningAcrossVariants() {
        val mono = engine(variant = OrbVariant.Mono).settle(OrbState.Listening, 3f, OrbSignal(input = 1f))
        assertDot(OrbDot(122.20331f, 120.87410f, 0.61982996f, 136, 138, 171, 0.100f), mono.first(), "mono first")
        assertDot(OrbDot(116.69606f, 118.68925f, 2.7121146f, 181, 175, 222, 0.999f), mono.last(), "mono last")
        val spectral = engine(variant = OrbVariant.Spectral).settle(OrbState.Listening, 3f, OrbSignal(input = 1f))
        assertDot(OrbDot(122.20331f, 120.87410f, 0.61982996f, 142, 152, 195, 0.100f), spectral.first(), "spectral first")
        assertDot(OrbDot(116.69606f, 118.68925f, 2.7121146f, 189, 194, 228, 0.999f), spectral.last(), "spectral last")
    }

    @Test fun matchesPrototypeThinkingConnectingInterrupted() {
        val thinking = engine().settle(OrbState.Thinking, 3f)
        assertDot(OrbDot(117.29791f, 119.35798f, 0.70424576f, 98, 98, 102, 0.100f), thinking.first(), "thinking first")
        assertDot(OrbDot(118.39230f, 120.90954f, 4.8753164f, 183, 183, 191, 1.000f), thinking.last(), "thinking last")
        val connecting = engine().settle(OrbState.Connecting, 3f)
        assertDot(OrbDot(194.20217f, 95.108619f, 0.70649436f, 93, 84, 125, 0.100f), connecting.first(), "connecting first")
        assertDot(OrbDot(51.892289f, 134.84040f, 3.0793982f, 129, 118, 174, 0.998f), connecting.last(), "connecting last")
        val interrupted = engine().settle(OrbState.Interrupted, 1f)
        assertDot(OrbDot(123.37573f, 121.16811f, 0.70513185f, 102, 94, 134, 0.100f), interrupted.first(), "interrupted first")
        assertDot(OrbDot(114.93950f, 118.24890f, 3.0807607f, 157, 146, 202, 0.999f), interrupted.last(), "interrupted last")
    }

    @Test fun matchesPrototypeCompactGlyph() {
        val glyph = engine(32f, compact = true)
        val frame = glyph.settle(OrbState.Listening, 1f, OrbSignal(input = 1f))
        assertEquals(64, frame.size)
        // The user's low band fattens even the far dot here, so it clears the 0.35 px floor.
        assertDot(OrbDot(15.032601f, 16.656855f, 0.42980158f, 136, 138, 178, 0.100f), frame.first(), "compact first")
    }
}
