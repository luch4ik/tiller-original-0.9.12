package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/**
 * The shaders are shared source: `RIPPLE_SHADER_SRC` and `VEIL_SHADER_SRC` are
 * compiled as AGSL on Android and as SkSL here and on iOS. Skiko's compiler is
 * strict about the same things AGSL is, so a green run here is real evidence
 * that a syntax or type error has not shipped — which is otherwise only
 * discoverable by watching for one `Log.i` line, once per process, at the first
 * moment an effect happens to fire.
 *
 * Both `actual`s return null rather than throwing on a compile failure (the
 * effect is meant to degrade, not crash), so "compiles" is asserted as
 * "returns a brush/effect for sane inputs".
 */
class ShaderCompileTest {

    @Test
    fun veilSkSlCompiles() {
        assertNotNull(
            fluidVeilBrush(progress = 0.25f, timeSec = 0.4f, width = 1080f, height = 2340f),
            "VEIL_SHADER_SRC failed to compile as SkSL — the desktop and iOS veil " +
                "silently falls back to the Path sweep when this happens",
        )
    }

    @Test
    fun veilCoversBothHalvesOfTheSweep() {
        // The cover (<0.5) and release (>=0.5) halves take different branches.
        assertNotNull(fluidVeilBrush(0.10f, 0f, 1080f, 2340f))
        assertNotNull(fluidVeilBrush(0.90f, 1.2f, 1080f, 2340f))
    }

    @Test
    fun veilRefusesADegenerateLayer() {
        assertNull(fluidVeilBrush(0.3f, 0f, 0f, 2340f))
        assertNull(fluidVeilBrush(0.3f, 0f, 1080f, 0f))
    }

    @Test
    fun rippleSkSlCompiles() {
        assertNotNull(
            rippleRenderEffect(
                progress = 0.4f,
                centerX = 990f, centerY = 120f,
                width = 1080f, height = 260f,
                amplitudePx = 19f, swellPx = 250f, gain = 0.22f,
            ),
            "RIPPLE_SHADER_SRC failed to compile as SkSL",
        )
    }

    @Test
    fun rippleRefusesADegenerateLayer() {
        assertNull(rippleRenderEffect(0.4f, 0f, 0f, 0f, 260f, 19f, 250f, 0.22f))
        // swell 0 would divide by zero in the shader.
        assertNull(rippleRenderEffect(0.4f, 0f, 0f, 1080f, 260f, 19f, 0f, 0.22f))
    }
}
