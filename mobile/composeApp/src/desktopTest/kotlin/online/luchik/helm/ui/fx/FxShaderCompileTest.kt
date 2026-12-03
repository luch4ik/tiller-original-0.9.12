package online.luchik.helm.ui.fx

import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Every shader in the fx package is shared source compiled as AGSL on Android
 * and as SkSL here and on iOS. Skiko's compiler is as strict as AGSL, so a
 * green run is real evidence that no syntax or type error ships — which on a
 * device is otherwise one Log line, once, the first time an effect fires.
 */
class FxShaderCompileTest {

    private val veilUniforms = FxUniforms()
        .float2("uRes", 1080f, 810f).float("uTime", 3.2f).float("uProg", 0f).float("uDp", 2.75f)
        .color("uAccent", androidx.compose.ui.graphics.Color(0xFF8DA99A))

    @Test
    fun everyGenerationShaderCompiles() {
        for ((name, program) in listOf(
            "image" to FxPrograms.image, "video" to FxPrograms.video, "music" to FxPrograms.music,
            "speech" to FxPrograms.speech, "model" to FxPrograms.model,
        )) {
            assertTrue(program.available, "$name shader failed to compile as SkSL — the veil silently falls back to the flat slot")
            assertNotNull(program.brush(veilUniforms), "$name produced no brush")
        }
    }

    @Test
    fun revealCompilesAsAContentEffect() {
        assertTrue(FxPrograms.reveal.available, "reveal shader failed to compile")
        val u = FxUniforms().float2("uRes", 1080f, 810f).float("uProg", 0.4f).float("uDp", 2.75f)
            .color("uAccent", androidx.compose.ui.graphics.Color(0xFF8DA99A))
        assertNotNull(FxPrograms.reveal.renderEffect(u, "content"))
    }

    @Test
    fun orbCompiles() {
        assertTrue(FxPrograms.orb.available, "orb shader failed to compile — VoiceOrb silently falls back to the CPU lattice")
        val u = FxUniforms().float2("uRes", 660f, 660f).float("uTime", 1.5f).float("uDp", 3f).float("uCompact", 0f)
            .color("uAccent", androidx.compose.ui.graphics.Color(0xFF8DA99A))
            .float4("uB0", .82f, .3f, 0f, .012f).float4("uB1", 0f, 1f, 0f, 0f).float4("uB2", .7f, .6f, 0f, 2.1f)
            .float4("uLev", 0f, .8f, .8f, .7f).float4("uLev2", .6f, 0f, 0f, 0f)
        assertNotNull(FxPrograms.orb.brush(u))
    }

    @Test
    fun backdropCompiles() {
        assertTrue(FxPrograms.backdrop.available, "backdrop shader failed to compile — the app would show flat black instead of the glow")
        assertNotNull(FxPrograms.backdrop.brush(FxUniforms().float2("uRes", 1080f, 2340f).float("uTime", 1f).float("uProg", 0f).float("uDp", 2.75f).color("uAccent", androidx.compose.ui.graphics.Color(0xFF8DA99A))))
    }
}
