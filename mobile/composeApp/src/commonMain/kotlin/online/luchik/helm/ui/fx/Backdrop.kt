package online.luchik.helm.ui.fx

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import online.luchik.helm.ui.Palette
import kotlin.math.roundToInt

/** Which platforms paint the field themselves; the desktop leaves it to the compositor. */
expect val backdropPaintedByApp: Boolean

/**
 * One glow for the whole window, like a wallpaper: the root paints it, and
 * every screen, drawer or sheet that would have painted the canvas colour
 * draws the same field at its own window position ([Modifier.backdropFill]).
 * That is exactly what Hyprland's xray does on the desktop — the drawer shows
 * the scene *behind the window*, not a second copy of it.
 *
 * Two ways to get the pixels:
 * - Skiko (iOS): the shader is rasterised once into a ≤480 px bitmap on a
 *   software canvas and blitted, bilinearly upscaled.
 * - Android: HWUI refuses RuntimeShader on a software canvas
 *   ("Software rendering doesn't support RuntimeShader"), so the field is
 *   drawn straight from the GPU brush, in window coordinates. The root wraps
 *   it in an offscreen-composited layer, which HWUI keeps as a texture until
 *   the layer is invalidated — so scrolling and animation above it cost one
 *   texture blit, not a full-screen shader per frame.
 */
internal object BackdropField {
    /** The field is very low frequency, so the bitmap route resolves at most this wide. */
    private const val MAX_BITMAP_WIDTH = 480

    private var root = IntSize.Zero
    private var rootDensity = 0f
    /** The window the field is laid out for, as recorded by the root; zero before the first layout. */
    val rootSize: IntSize get() = root
    val density: Float get() = rootDensity
    private var scale = 1f
    private var bitmap: ImageBitmap? = null
    private var rasterUnsupported = false

    /**
     * How many on-screen surfaces show the glow (the gate, the empty home).
     * Zero → plain black everywhere, like Gemini behind a conversation.
     */
    var animatedCount by mutableStateOf(0)
    val animated: Boolean get() = animatedCount > 0

    /**
     * Seconds since the glow appeared. The grow runs over the first second and
     * the root stops the clock at [SETTLED]; from then on the frame is frozen —
     * on Android the offscreen layer is a cached texture, on Skiko the ≤480 px
     * bitmap.
     */
    var time by mutableStateOf(0f)
    /** The clock value of the settled frame; anything ≥ 1 renders the same picture. */
    const val SETTLED = 1f
    val growing: Boolean get() = time < SETTLED

    /** The glow's current brightness 0..1, following [Glow.level] with a short lag; 0 until it first appears. */
    var presence by mutableStateOf(0f)

    val available: Boolean get() = backdropPaintedByApp && FxPrograms.backdrop.available

    /** The root records the window size; every fill aligns to it. */
    fun setRoot(w: Int, h: Int, dp: Float) {
        if (root != IntSize(w, h) || rootDensity != dp) {
            root = IntSize(w, h)
            rootDensity = dp
            bitmap = null
        }
    }

    private var bitmapTime = -1f
    private var bitmapPresence = -1f
    /** Drop the resting bitmap when the clock or the presence it was drawn at is no longer the current one. */
    private fun freshenBitmap() { if (bitmap != null && (bitmapTime != time || bitmapPresence != presence)) bitmap = null }

    private fun brushFor(w: Float, h: Float, dp: Float, t: Float = time): ShaderBrush? = FxPrograms.backdrop.brush(
        FxUniforms().float2("uRes", w, h).float("uTime", t).float("uProg", presence).float("uDp", dp).color("uAccent", Palette.Accent),
    ) as? ShaderBrush

    /** The bitmap for the current root, rasterising it on first use; null where the platform cannot. */
    private fun cachedBitmap(): ImageBitmap? {
        if (rasterUnsupported || root.width <= 0 || root.height <= 0) return null
        freshenBitmap()
        bitmap?.let { return it }
        val s = minOf(1f, MAX_BITMAP_WIDTH.toFloat() / root.width)
        val image = rasterise((root.width * s).roundToInt().coerceAtLeast(1), (root.height * s).roundToInt().coerceAtLeast(1), rootDensity * s, time)
        if (image == null) { rasterUnsupported = true; return null }
        bitmap = image
        bitmapTime = time
        bitmapPresence = presence
        scale = s
        return image
    }

    /**
     * The field as pixels on a software bitmap canvas. Guarded and probed: a
     * platform that refuses runtime shaders off the GPU (Android) returns null
     * and the direct GPU route takes over; it never crashes the root.
     */
    internal fun rasterise(bw: Int, bh: Int, dp: Float, t: Float = 0f): ImageBitmap? {
        if (!FxPrograms.backdrop.available || bw <= 0 || bh <= 0) return null
        val brush = brushFor(bw.toFloat(), bh.toFloat(), dp, t) ?: return null
        return runCatching {
            val img = ImageBitmap(bw, bh)
            val paint = Paint().also { it.shader = brush.createShader(Size(bw.toFloat(), bh.toFloat())) }
            androidx.compose.ui.graphics.Canvas(img).drawRect(0f, 0f, bw.toFloat(), bh.toFloat(), paint)
            val probe = img.toPixelMap(bw / 2, bh / 2, 1, 1)[0, 0]
            if (probe.alpha < 0.5f) { fxLog("backdrop: the raster came out blank — drawing the field directly"); null } else img
        }.onFailure { fxLog("backdrop: cannot rasterise the field here (${it.message}) — drawing it directly on the GPU") }.getOrNull()
    }

    /** Draw the field so that [origin] (this scope's position in the root) lines up with the window. */
    fun draw(scope: DrawScope, origin: Offset) {
        scope.drawRect(Palette.Canvas)
        // The glow rests at Glow.EMBER behind a conversation and at Glow.HOME on the gate and the empty
        // home, re-lighting on events (Glow); nothing is painted until it has appeared once.
        if (!available || presence <= 0f || root.width <= 0 || root.height <= 0) return
        // While growing or re-lighting, draw straight from the GPU brush; a settled frame comes from the cache.
        val image = if (growing || Glow.animating || presence != Glow.level()) null else cachedBitmap()
        if (image != null) {
            val w = scope.size.width
            val h = scope.size.height
            val sx = (origin.x * scale).roundToInt().coerceIn(0, (image.width - 1).coerceAtLeast(0))
            val sy = (origin.y * scale).roundToInt().coerceIn(0, (image.height - 1).coerceAtLeast(0))
            val sw = (w * scale).roundToInt().coerceAtMost(image.width - sx)
            val sh = (h * scale).roundToInt().coerceAtMost(image.height - sy)
            if (sw <= 0 || sh <= 0) return
            scope.drawImage(
                image = image,
                srcOffset = IntOffset(sx, sy),
                srcSize = IntSize(sw, sh),
                dstOffset = IntOffset.Zero,
                dstSize = IntSize(w.roundToInt(), h.roundToInt()),
                filterQuality = FilterQuality.Low,
            )
            return
        }
        // Direct: the brush evaluates in window space, so a drawer or sheet at `origin` shows the
        // part of the field that sits behind it. The node's own clip bounds the draw.
        val brush: Brush = brushFor(root.width.toFloat(), root.height.toFloat(), rootDensity) ?: return
        scope.translate(-origin.x, -origin.y) {
            drawRect(brush, size = Size(root.width.toFloat(), root.height.toFloat()))
        }
    }
}

/** Where a compile or raster problem is reported, once. */
internal expect fun fxLog(message: String)

/** Time constant of the presence lag (was 22 % per frame — twice as fast at 120 Hz as at 60). */
internal const val PRESENCE_LAG_S = 0.067f
/** Presence update period while only the breath or a voice follow is moving (30 Hz). */
internal const val STEADY_STEP_NS = 33_000_000L

/**
 * The root's field. Put this first inside the app's root Box; it records the
 * window size and, where the field is drawn directly, its offscreen layer is
 * the texture HWUI keeps between frames.
 */
/**
 * Mark a surface that holds the glow at full ([Glow.HOME]) while it is composed
 * — the gate, the empty home. Behind a conversation the glow rests at
 * [Glow.EMBER] and re-lights on events (see [Glow]). The very first holder
 * starts the one-second grow; leaving the home is one of the re-lights.
 */
@Composable
fun BackdropAnimated() {
    androidx.compose.runtime.DisposableEffect(Unit) {
        // The very first appearance is the grow itself; only a return to the home is a re-light.
        val firstLight = BackdropField.presence <= 0f
        if (BackdropField.animatedCount == 0 && firstLight) {
            BackdropField.time = if (online.luchik.helm.ui.Motion.reduced) BackdropField.SETTLED else 0f
            BackdropField.presence = Glow.HOME
        }
        BackdropField.animatedCount++
        Glow.base = Glow.HOME
        if (!firstLight) Glow.pulse(0.6f)
        onDispose {
            BackdropField.animatedCount--
            if (BackdropField.animatedCount == 0) { Glow.base = Glow.EMBER; Glow.pulse(0.5f, 1200) }
        }
    }
}
@Composable
fun Backdrop(modifier: Modifier = Modifier) {
    // The grow runs once (time 0→1); after that the clock ticks only while the glow is re-lighting —
    // a pulse, typing, a running turn's breath — and stops the moment presence has settled, so a
    // quiet screen costs nothing per frame (the layer is cached).
    val holders = BackdropField.animatedCount
    val wake = Glow.wake
    androidx.compose.runtime.LaunchedEffect(holders > 0, wake, Glow.breathing) {
        if (online.luchik.helm.ui.Motion.reduced) {
            BackdropField.time = BackdropField.SETTLED
            BackdropField.presence = if (holders > 0) Glow.HOME else Glow.EMBER
            Glow.parked()
            return@LaunchedEffect
        }
        if (BackdropField.presence <= 0f) BackdropField.presence = Glow.base
        var lastNanos = -1L
        var lastUpdate = -1L
        while (true) {
            var done = false
            androidx.compose.runtime.withFrameNanos { now ->
                Glow.clock(now)
                // Steady motion only (breath, voice): touch presence at 30 Hz, so the frames in between are
                // not drawn at all. A pulse, a keystroke or the grow keeps every frame.
                if (!BackdropField.growing && Glow.steady && lastUpdate > 0 && now - lastUpdate < STEADY_STEP_NS) return@withFrameNanos
                val dt = if (lastNanos > 0) ((now - lastNanos) / 1e9f).coerceIn(0f, 0.1f) else 1f / 60f
                if (BackdropField.growing) BackdropField.time = minOf(BackdropField.SETTLED, BackdropField.time + dt)
                lastNanos = now
                lastUpdate = now
                val target = Glow.level()
                val p = BackdropField.presence
                // Presence follows the level with a ~67 ms time constant — in seconds, not frames, so a
                // 120 Hz phone, a 60 Hz one and the web canvas all attack at the same speed.
                val k = 1f - kotlin.math.exp(-dt / PRESENCE_LAG_S)
                val next = p + (target - p) * k
                BackdropField.presence = if (kotlin.math.abs(next - target) < 0.002f) target else next
                done = !BackdropField.growing && !Glow.animating && BackdropField.presence == target
            }
            if (done) break
        }
        Glow.parked()
    }
    // The field is laid out against the area above the keyboard (`imePadding`), like the web's
    // `interactive-widget=resizes-content` viewport: the glow stays behind the composer while typing
    // instead of sinking under the IME (2026-09-20 review — the typing shimmer was invisible).
    Canvas(
        modifier.fillMaxSize().imePadding().graphicsLayer {
            compositingStrategy = CompositingStrategy.Offscreen
            // The glow yields to the drawer's aurora as the drawer comes in: layer alpha follows the
            // swipe (a draw-phase read; the cached texture is recomposited, not re-rendered).
            alpha = 1f - smooth(online.luchik.helm.ui.DrawerSwipe.progress())
        },
    ) {
        val w = size.width.toInt()
        val h = size.height.toInt()
        if (w <= 0 || h <= 0) return@Canvas
        BackdropField.setRoot(w, h, density)
        BackdropField.time; BackdropField.presence // read in the draw phase: a tick invalidates only this layer
        BackdropField.draw(this, Offset.Zero)
    }
}

/**
 * Replaces `background(Palette.Canvas)` on screens, drawers and sheets: the
 * window's field, aligned to where this node sits in the root.
 */
@Composable
fun Modifier.backdropFill(): Modifier {
    var origin by remember { mutableStateOf(Offset.Zero) }
    return this
        .onGloballyPositioned { origin = it.positionInRoot() }
        .clipToBounds()
        .drawBehind { BackdropField.time; BackdropField.presence; BackdropField.draw(this, origin) }
}
