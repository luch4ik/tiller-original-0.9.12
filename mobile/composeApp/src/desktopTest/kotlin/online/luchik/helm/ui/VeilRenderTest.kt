package online.luchik.helm.ui

import java.io.File
import online.luchik.helm.state.AccentColor
import androidx.compose.ui.graphics.Color
import kotlin.test.Test
import kotlin.test.assertTrue
import org.jetbrains.skia.Bitmap
import org.jetbrains.skia.ImageInfo
import org.jetbrains.skia.EncodedImageFormat
import org.jetbrains.skia.Paint
import org.jetbrains.skia.Rect
import org.jetbrains.skia.RuntimeEffect
import org.jetbrains.skia.RuntimeShaderBuilder
import org.jetbrains.skia.Surface

/**
 * Look at the veil instead of trusting the arithmetic.
 *
 * The frontier used to overshoot gamut — at d = 0 the shader summed to
 * (1.095, 0.969, 1.330), so red and blue clamped on write and the brightest
 * part of the sweep rendered near-white with a green deficit rather than mauve.
 * That is not visible on device: Samsung's screenrecord encoder is blind to
 * RuntimeShader on the S23+ (SESSION-2026-09-02 §3), and `exec-out screencap`
 * is ~300ms per frame, too slow to land inside a 600ms sweep. Rendering the
 * same source through Skia sidesteps both.
 *
 * Assertions are on hue rather than on exact values, so retuning the glow does
 * not break the test — only losing the mauve does.
 */
/** The veil test's fixed accent input (the old default sage); the app default is Lavender since 2026-09-20. */
private const val MUTED_SAGE_FOR_VEIL_TEST = 0xFF8DA99A

class VeilRenderTest {

    private fun render(progress: Float, w: Int = 360, h: Int = 720, accent: Color = Color(MUTED_SAGE_FOR_VEIL_TEST)): IntArray {
        val effect = RuntimeEffect.makeForShader(VEIL_SHADER_SRC)
        val builder = RuntimeShaderBuilder(effect)
        builder.uniform("uRes", w.toFloat(), h.toFloat())
        builder.uniform("uProg", progress)
        builder.uniform("uTime", 0.35f)
        builder.uniform("uAccent", accent.red, accent.green, accent.blue, accent.alpha)
        val surface = Surface.makeRasterN32Premul(w, h)
        surface.canvas.drawRect(
            Rect(0f, 0f, w.toFloat(), h.toFloat()),
            Paint().also { it.shader = builder.makeShader() },
        )
        val bitmap = Bitmap()
        bitmap.allocPixels(ImageInfo.makeN32Premul(w, h))
        check(surface.readPixels(bitmap, 0, 0)) { "could not read the rendered veil back" }
        return IntArray(w * h) { bitmap.getColor(it % w, it / w) }
    }

    /** The single brightest pixel of the sweep — the frontier's core. */
    private fun brightest(px: IntArray): Triple<Int, Int, Int> {
        var best = -1
        var lum = -1
        px.forEach { c ->
            val r = (c shr 16) and 0xFF
            val g = (c shr 8) and 0xFF
            val b = c and 0xFF
            val a = (c ushr 24) and 0xFF
            if (a > 40) {
                val l = r + g + b
                if (l > lum) { lum = l; best = c }
            }
        }
        return Triple((best shr 16) and 0xFF, (best shr 8) and 0xFF, best and 0xFF)
    }

    @Test
    fun frontierIsMutedSageAndNotBlownOut() {
        val (r, g, b) = brightest(render(0.35f))
        println("veil frontier peak = rgb($r, $g, $b)")

        // Muted sage is green-led, with blue between red and green.
        assertTrue(g > b && b > r, "frontier isn't sage — rgb($r, $g, $b)")
        assertTrue(g - r < 45, "frontier became saturated — rgb($r, $g, $b)")

        // The old shader clamped two channels flat at 255, which is exactly how
        // hue got destroyed. Peak lands at 0.92 by construction; allow slack for
        // premultiply/8-bit rounding but not for a clamp.
        assertTrue(b < 250, "blue is pinned at the ceiling ($b) — the core is clipping again")
        assertTrue(r < 250, "red is pinned at the ceiling ($r) — the core is clipping again")

        // ...and it must still actually be bright, not a dim smear.
        assertTrue(g in 70..150, "frontier should be restrained but visible (green $g)")
    }

    @Test
    fun everyAccentReachesRenderedFrontier() {
        val rendered = AccentColor.entries.map { accent ->
            val color = Color(accent.argb)
            val peak = brightest(render(0.35f, accent = color))
            val actual = listOf(peak.first, peak.second, peak.third)
            val expected = listOf(color.red, color.green, color.blue)
            for (a in 0..2) for (b in 0..2) {
                if (expected[a] - expected[b] > 0.025f) {
                    assertTrue(actual[a] > actual[b], "${accent.id}: hue lost in $peak")
                }
            }
            assertTrue(actual.max() < 250, "${accent.id}: clipped frontier")
            peak
        }
        assertTrue(rendered.toSet().size == AccentColor.entries.size, "accents rendered identically")
    }

    @Test
    fun bodyStaysTranslucentSoContentShowsThrough() {
        val px = render(0.35f)
        val alphas = px.map { (it ushr 24) and 0xFF }
        val opaque = alphas.count { it > 250 }
        assertTrue(alphas.max() <= 90, "transition must not obscure the conversation")
        println("veil: ${opaque * 100 / alphas.size}% of pixels fully opaque")
        // A veil that is an opaque slab everywhere reads as a black wipe, which
        // is the complaint SESSION-2026-09-02 recorded. The body tops out at
        // alpha 0.80; only the frontier itself approaches 1.
        assertTrue(opaque * 100 / alphas.size < 25, "the veil is a solid slab, not glass")
    }

    @Test
    fun sweepStillsForTheEye() {
        val dir = File("build/reports/veil")
        dir.mkdirs()
        listOf(0.15f, 0.30f, 0.45f, 0.60f, 0.80f).forEach { p ->
            val w = 360
            val h = 720
            val effect = RuntimeEffect.makeForShader(VEIL_SHADER_SRC)
            val builder = RuntimeShaderBuilder(effect)
            builder.uniform("uRes", w.toFloat(), h.toFloat())
            builder.uniform("uProg", p)
            builder.uniform("uTime", 0.35f)
            val accent = Color(MUTED_SAGE_FOR_VEIL_TEST)
            builder.uniform("uAccent", accent.red, accent.green, accent.blue, accent.alpha)
            // Over the app's real ground, so "shows through" means something.
            val surface = Surface.makeRasterN32Premul(w, h)
            surface.canvas.drawRect(Rect(0f, 0f, w.toFloat(), h.toFloat()), Paint().also { it.color = 0xFF101014.toInt() })
            for (i in 0 until 26) {
                surface.canvas.drawRect(
                    Rect(24f, 30f + i * 26f, 24f + (60 + (i * 37) % 240), 30f + i * 26f + 12f),
                    Paint().also { it.color = 0xFFB8B8C4.toInt() },
                )
            }
            surface.canvas.drawRect(Rect(0f, 0f, w.toFloat(), h.toFloat()), Paint().also { it.shader = builder.makeShader() })
            val data = surface.makeImageSnapshot().encodeToData(EncodedImageFormat.PNG)!!
            File(dir, "veil-${(p * 100).toInt()}.png").writeBytes(data.bytes)
        }
        println("veil stills -> ${dir.absolutePath}")
        assertTrue(dir.listFiles()!!.isNotEmpty())
    }
}
