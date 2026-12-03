package online.luchik.helm.ui.fx

import java.io.File
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertTrue
import org.jetbrains.skia.Bitmap
import org.jetbrains.skia.EncodedImageFormat
import org.jetbrains.skia.ImageInfo
import org.jetbrains.skia.Paint
import org.jetbrains.skia.Rect
import org.jetbrains.skia.RuntimeEffect
import org.jetbrains.skia.RuntimeShaderBuilder
import org.jetbrains.skia.Surface

/**
 * Look at the shaders instead of trusting the arithmetic — the same route
 * VeilRenderTest takes. Stills land in build/reports/genfx for the eye; the
 * assertions pin what "elegant" means in numbers: dark, never blown out,
 * greyscale with the accent confined to a small share of pixels, animated
 * but smooth (adjacent frames differ a little, never a lot).
 */
class FxShaderRenderTest {

    private class Frame(val w: Int, val h: Int, val px: IntArray) {
        fun r(i: Int) = (px[i] shr 16) and 0xFF
        fun g(i: Int) = (px[i] shr 8) and 0xFF
        fun b(i: Int) = px[i] and 0xFF
        fun a(i: Int) = (px[i] ushr 24) and 0xFF
        fun lum(i: Int) = (r(i) + g(i) + b(i)) / 3.0
    }

    private fun render(source: String, w: Int, h: Int, time: Float, dp: Float = 2.75f, extra: (RuntimeShaderBuilder) -> Unit = {}): Frame {
        val effect = RuntimeEffect.makeForShader(source)
        val builder = RuntimeShaderBuilder(effect)
        builder.uniform("uRes", w.toFloat(), h.toFloat())
        runCatching { builder.uniform("uTime", time) }
        runCatching { builder.uniform("uProg", 0f) }
        builder.uniform("uDp", dp)
        builder.uniform("uAccent", 0x8D / 255f, 0xA9 / 255f, 0x9A / 255f, 1f)
        extra(builder)
        val surface = Surface.makeRasterN32Premul(w, h)
        surface.canvas.drawRect(Rect(0f, 0f, w.toFloat(), h.toFloat()), Paint().also { it.shader = builder.makeShader() })
        val bitmap = Bitmap()
        bitmap.allocPixels(ImageInfo.makeN32Premul(w, h))
        check(surface.readPixels(bitmap, 0, 0))
        return Frame(w, h, IntArray(w * h) { bitmap.getColor(it % w, it / w) })
    }

    private fun still(name: String, source: String, w: Int, h: Int, time: Float, dp: Float = 2.75f, extra: (RuntimeShaderBuilder) -> Unit = {}) {
        val dir = File("build/reports/genfx").also { it.mkdirs() }
        val effect = RuntimeEffect.makeForShader(source)
        val builder = RuntimeShaderBuilder(effect)
        builder.uniform("uRes", w.toFloat(), h.toFloat())
        runCatching { builder.uniform("uTime", time) }
        runCatching { builder.uniform("uProg", 0f) }
        builder.uniform("uDp", dp)
        builder.uniform("uAccent", 0x8D / 255f, 0xA9 / 255f, 0x9A / 255f, 1f)
        extra(builder)
        val surface = Surface.makeRasterN32Premul(w, h)
        surface.canvas.drawRect(Rect(0f, 0f, w.toFloat(), h.toFloat()), Paint().also { it.color = 0xFF000000.toInt() })
        surface.canvas.drawRect(Rect(0f, 0f, w.toFloat(), h.toFloat()), Paint().also { it.shader = builder.makeShader() })
        File(dir, "$name.png").writeBytes(surface.makeImageSnapshot().encodeToData(EncodedImageFormat.PNG)!!.bytes)
    }

    private val veils = listOf(
        Triple("image", GenShaders.IMAGE, 990 to 742),
        Triple("video", GenShaders.VIDEO, 990 to 556),
        Triple("music", GenShaders.MUSIC, 990 to 198),
        Triple("speech", GenShaders.SPEECH, 990 to 154),
        Triple("model", GenShaders.MODEL, 990 to 556),
    )

    @Test
    fun veilsAreDarkRestrainedAndNeverBlownOut() {
        for ((name, src, dims) in veils) {
            val f = render(src, dims.first, dims.second, 4.1f)
            val inside = (0 until f.px.size).filter { f.a(it) > 200 }
            assertTrue(inside.size > f.px.size * 0.8, "$name: the slot should be nearly fully covered, got ${inside.size * 100 / f.px.size}%")
            val mean = inside.map { f.lum(it) }.average()
            assertTrue(mean in 8.0..70.0, "$name: mean luminance $mean — must stay a dark instrument surface")
            val blown = inside.count { f.lum(it) > 245 }
            assertTrue(blown < inside.size * 0.003, "$name: ${blown} near-white pixels — the shader is clipping")
            // Accent is a hairline element: strongly tinted pixels stay a small share.
            val tinted = inside.count { (f.g(it) - f.r(it)) > 18 && f.g(it) > 40 }
            assertTrue(tinted < inside.size * 0.12, "$name: ${tinted * 100 / inside.size}% of pixels are accent-tinted — the accent should be one thin live element")
        }
    }

    @Test
    fun veilsAnimateSmoothly() {
        for ((name, src, dims) in veils) {
            val a = render(src, dims.first / 2, dims.second / 2, 2.00f)
            val b = render(src, dims.first / 2, dims.second / 2, 2.05f)
            val c = render(src, dims.first / 2, dims.second / 2, 4.60f)
            val near = (0 until a.px.size).map { abs(a.lum(it) - b.lum(it)) }.average()
            val far = (0 until a.px.size).map { abs(a.lum(it) - c.lum(it)) }.average()
            assertTrue(far > 0.4, "$name: frames 2.6 s apart barely differ ($far) — is it animating?")
            assertTrue(near < 14.0, "$name: adjacent frames differ by $near on average — that flickers")
        }
    }

    @Test
    fun revealEndsOnTheUntouchedPicture() {
        // At progress 1 the reveal must hand the picture back exactly (alpha and colour).
        val w = 240
        val h = 180
        val effect = RuntimeEffect.makeForShader(GenShaders.REVEAL)
        val picture = Surface.makeRasterN32Premul(w, h).also {
            it.canvas.drawRect(Rect(0f, 0f, w.toFloat(), h.toFloat()), Paint().also { p -> p.color = 0xFF3C6E71.toInt() })
        }.makeImageSnapshot()
        val builder = RuntimeShaderBuilder(effect)
        builder.uniform("uRes", w.toFloat(), h.toFloat())
        builder.uniform("uProg", 1f)
        builder.uniform("uDp", 2.75f)
        builder.uniform("uAccent", 0x8D / 255f, 0xA9 / 255f, 0x9A / 255f, 1f)
        builder.child("content", picture.makeShader(org.jetbrains.skia.FilterTileMode.CLAMP, org.jetbrains.skia.FilterTileMode.CLAMP, org.jetbrains.skia.SamplingMode.DEFAULT, null))
        val surface = Surface.makeRasterN32Premul(w, h)
        surface.canvas.drawRect(Rect(0f, 0f, w.toFloat(), h.toFloat()), Paint().also { it.shader = builder.makeShader() })
        val bitmap = Bitmap().also { it.allocPixels(ImageInfo.makeN32Premul(w, h)) }
        check(surface.readPixels(bitmap, 0, 0))
        val c = bitmap.getColor(w / 2, h / 2)
        val r = (c shr 16) and 0xFF; val g = (c shr 8) and 0xFF; val b = c and 0xFF; val a = (c ushr 24) and 0xFF
        assertTrue(a == 255, "reveal at 1.0 must be opaque where the picture is, got alpha $a")
        assertTrue(abs(r - 0x3C) <= 2 && abs(g - 0x6E) <= 2 && abs(b - 0x71) <= 2, "reveal at 1.0 changed the picture: rgb($r,$g,$b)")
    }

    @Test
    fun backdropIsOneBlueGlowBottomRightThatGrowsThenHolds() {
        // 360×780 px at dp .9 is a 400×867 CSS-px phone: Gemini's narrow layout.
        val on: (RuntimeShaderBuilder) -> Unit = { it.uniform("uProg", 1f) }   // presence: held
        val f = render(BackdropShader.SOURCE, 360, 780, 1f, 0.9f, on)
        assertTrue((0 until f.px.size).all { f.a(it) == 255 }, "backdrop must be opaque")
        val mean = (0 until f.px.size).map { f.lum(it) }.average()
        assertTrue(mean in 3.0..45.0, "backdrop mean luminance $mean — one glow on black, not a wash")
        val lit = (0 until f.px.size).filter { f.lum(it) > 8 }
        assertTrue(lit.isNotEmpty() && lit.all { f.b(it) > f.r(it) + 10 }, "the glow is Gemini's deep blue: blue well above red wherever it is lit")
        assertTrue((0 until f.px.size).maxOf { f.lum(it) } < 110.0, "glow too bright for text to sit on")
        // Top half stays black; the glow lives low and leans right (the bloom eats its left).
        val top = (0 until f.h / 2).flatMap { y -> (0 until f.w).map { x -> f.lum(y * f.w + x) } }.average()
        val bottomLeft = (f.h * 2 / 3 until f.h).flatMap { y -> (0 until f.w / 3).map { x -> f.lum(y * f.w + x) } }.average()
        val bottomRight = (f.h * 2 / 3 until f.h).flatMap { y -> (f.w * 2 / 3 until f.w).map { x -> f.lum(y * f.w + x) } }.average()
        assertTrue(top < 2.0, "the top half should be bare canvas ($top)")
        assertTrue(bottomRight > 12.0 && bottomRight > bottomLeft * 0.8, "the glow should sit low, weighted right ($bottomRight vs $bottomLeft)")
        // It grows in over a second, then holds: nothing at t=0, partial at t=.4, identical at t=1 and t=10.
        val z = render(BackdropShader.SOURCE, 180, 390, 0f, 0.45f, on)
        val half = render(BackdropShader.SOURCE, 180, 390, 0.4f, 0.45f, on)
        val one = render(BackdropShader.SOURCE, 180, 390, 1f, 0.45f, on)
        val later = render(BackdropShader.SOURCE, 180, 390, 10f, 0.45f, on)
        assertTrue((0 until z.px.size).map { z.lum(it) }.average() < 1.0, "the glow should start from nothing")
        val hm = (0 until half.px.size).map { half.lum(it) }.average(); val om = (0 until one.px.size).map { one.lum(it) }.average()
        assertTrue(hm > 0.5 && hm < om, "the glow should be mid-grow at .4 s ($hm vs $om)")
        assertTrue((0 until one.px.size).all { one.px[it] == later.px[it] }, "the settled glow must be a frozen frame")
        // 800×500 px at dp .6 is a 1333×833 CSS-px window: Gemini's wide layout, the glow centred low.
        val w = render(BackdropShader.SOURCE, 800, 500, 1f, 0.6f, on)
        val left = (w.h / 2 until w.h).flatMap { y -> (0 until w.w / 4).map { x -> w.lum(y * w.w + x) } }.average()
        val mid = (w.h / 2 until w.h).flatMap { y -> (w.w * 3 / 8 until w.w * 5 / 8).map { x -> w.lum(y * w.w + x) } }.average()
        val topW = (0 until w.h / 4).flatMap { y -> (0 until w.w).map { x -> w.lum(y * w.w + x) } }.average()
        assertTrue(mid > left * 2.0 && mid > 5.0, "on a wide window the glow should be centred ($mid vs $left)")
        assertTrue(topW < 9.0, "on a wide window the top stays dark ($topW)")
        // Presence 0 is black: the fade-out ends in plain canvas.
        val gone = render(BackdropShader.SOURCE, 180, 390, 1f, 0.45f) { it.uniform("uProg", 0f) }
        assertTrue((0 until gone.px.size).map { gone.lum(it) }.average() < 1.0, "presence 0 must paint black")
    }

    @Test
    fun orbIsAParticleCloudWithinItsDisc() {
        val w = 440
        val setup: (RuntimeShaderBuilder) -> Unit = {
            it.uniform("uCompact", 0f)
            it.uniform("uB0", .82f, .3f, 0f, .012f); it.uniform("uB1", 0f, 1f, 0f, 0f); it.uniform("uB2", .7f, .6f, 0f, 1.3f)
            it.uniform("uLev", 0f, .8f, .8f, .7f); it.uniform("uLev2", .6f, 0f, 0f, 0f)
        }
        val f = render(OrbShader.SOURCE, w, w, 1.2f, 2f, setup)
        val outside = (0 until f.px.size).filter { i ->
            val x = i % w - w / 2.0; val y = i / w - w / 2.0
            Math.hypot(x, y) > w * 0.5 * 0.82 * 1.20
        }
        assertTrue(outside.all { f.a(it) == 0 }, "orb painted outside its shell")
        val inside = (0 until f.px.size).filter { i ->
            val x = i % w - w / 2.0; val y = i / w - w / 2.0
            Math.hypot(x, y) < w * 0.5 * 0.82 * 0.9
        }
        // Particles, not a fill: clearly lit motes cover a bounded share of the disc, and some of it stays dark
        // even mid-speech (gaussian tails make the cloud dense by design — this pins "cloud", not "disc").
        val lit = inside.count { f.a(it) > 128 }
        // The haze between motes stays well under half cover: the gaps are what make it a cloud.
        val dim = inside.count { f.a(it) < 96 }
        assertTrue(lit in (inside.size * 0.08).toInt()..(inside.size * 0.80).toInt(), "orb lit share ${lit * 100 / inside.size}% — should read as particles")
        assertTrue(dim > inside.size * 0.05, "orb has no gaps between motes (${dim * 100 / inside.size}% dim) — it reads as a solid disc")
    }

    @Test
    fun stillsForTheEye() {
        for ((name, src, dims) in veils) listOf(1.3f, 4.1f).forEach { t -> still("$name-${(t * 10).toInt()}", src, dims.first, dims.second, t) }
        still("backdrop", BackdropShader.SOURCE, 360, 780, 1f, 0.9f) { it.uniform("uProg", 1f) }
        // 1600 CSS px at dp 1 like `shots.py backdrop-wide`: at 800 the shader took the narrow branch and the
        // "wide" still never showed the desktop layout (2026-09-20 review).
        still("backdrop-wide", BackdropShader.SOURCE, 1600, 1000, 1f, 0.6f) { it.uniform("uProg", 1f) }
        listOf("idle" to floatArrayOf(.78f, .34f, .03f, 0f, 0f, 0f, 0f, 0f, .7f, .5f), "speaking" to floatArrayOf(.82f, .3f, 0f, .012f, 0f, 1f, 0f, 0f, .7f, .6f)).forEach { (state, b) ->
            still("orb-$state", OrbShader.SOURCE, 440, 440, 1.2f) {
                it.uniform("uCompact", 0f)
                it.uniform("uB0", b[0], b[1], b[2], b[3]); it.uniform("uB1", b[4], b[5], b[6], b[7]); it.uniform("uB2", b[8], b[9], 0f, 1.1f)
                it.uniform("uLev", 0f, .8f, .8f, .7f); it.uniform("uLev2", .6f, 0f, 0f, 0f)
            }
        }
        println("genfx stills -> ${File("build/reports/genfx").absolutePath}")
    }
}
