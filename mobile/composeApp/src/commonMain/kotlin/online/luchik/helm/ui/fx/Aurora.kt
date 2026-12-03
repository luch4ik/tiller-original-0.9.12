package online.luchik.helm.ui.fx

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.ui.Motion

/**
 * The two aurora hues — the current accent's own pair (Lavender: violet + the home glow's blue).
 * Getters, so a change under Settings › Accent recolours every aurora, wash and switch at once.
 */
val AuroraViolet: Color get() = Color(AppPreferences.accent.glowA)
val AuroraBlue: Color get() = Color(AppPreferences.accent.glowB)

private const val AURORA_STEPS = 240
private const val AURORA_PERIOD_MS = 16_000.0

/**
 * Two soft blobs drifting behind a header (drawer wordmark, sheet title) and fading into the black
 * glass below. Draw-phase only: the phase is a stepped state written from `withFrameNanos` — the
 * same pattern as [online.luchik.helm.ui.steppedPulse] — so nothing recomposes and a step only
 * invalidates this node's draw. When [animate] is false (drawer closed, desktop rail, reduce-motion)
 * one still frame is drawn.
 */
@Composable
fun Modifier.aurora(animate: Boolean, alpha: () -> Float = { 1f }): Modifier {
    var level by remember { mutableIntStateOf(AURORA_STEPS / 3) }
    val run = animate && !Motion.reduced
    LaunchedEffect(run) {
        if (!run) return@LaunchedEffect
        while (true) withFrameNanos { nanos ->
            val phase = ((nanos / 1_000_000.0) % AURORA_PERIOD_MS) / AURORA_PERIOD_MS
            val tri = if (phase < 0.5) phase * 2 else 2 - phase * 2 // 0..1..0, no seam
            val q = (tri * AURORA_STEPS).toInt().coerceIn(0, AURORA_STEPS)
            if (q != level) level = q
        }
    }
    return this.clipToBounds().drawBehind {
        // The drawer's swipe position (0 closed → 1 open) fades the aurora in; smoothstepped so the
        // first and last few dp of travel are quiet (owner: "fade in beautifully depending on swipe").
        val a = smooth(alpha().coerceIn(0f, 1f))
        if (a <= 0.005f) return@drawBehind
        val t = level / AURORA_STEPS.toFloat()
        val e = t * t * (3f - 2f * t) // smoothstep: eases the turnarounds
        val w = size.width
        val h = size.height
        // Violet: left, drifting right and down.
        val c1 = Offset(w * (0.05f + 0.30f * e), h * (0.05f + 0.25f * e))
        val r1 = w * (0.42f + 0.10f * e)
        drawCircle(
            Brush.radialGradient(listOf(AuroraViolet.copy(alpha = 0.64f * a), AuroraViolet.copy(alpha = 0f)), c1, r1),
            r1, c1,
        )
        // Blue: right, drifting left and up.
        val c2 = Offset(w * (0.78f - 0.30f * e), h * (0.22f - 0.12f * e))
        val r2 = w * (0.40f + 0.08f * (1f - e))
        drawCircle(
            Brush.radialGradient(listOf(AuroraBlue.copy(alpha = 0.66f * a), AuroraBlue.copy(alpha = 0f)), c2, r2),
            r2, c2,
        )
        // Fade into the glass: clear over the top quarter, black at the bottom edge.
        drawRect(Brush.verticalGradient(0.25f to Color.Transparent, 1f to Color.Black.copy(alpha = a)))
    }
}

/** Smoothstep 0..1: the ease every aurora crossfade shares. */
fun smooth(x: Float): Float { val t = x.coerceIn(0f, 1f); return t * t * (3f - 2f * t) }

/** The aurora as a horizontal brush, violet → blue, for the selected row and the switch track. */
fun auroraBrush(width: Float, alpha: Float, shift: Float = 0f): Brush = Brush.horizontalGradient(
    listOf(AuroraViolet.copy(alpha = alpha), AuroraBlue.copy(alpha = alpha), AuroraViolet.copy(alpha = alpha * 0.7f)),
    startX = -width * 0.5f + width * shift,
    endX = width * 1.5f + width * shift,
)

/**
 * The selected row's wash: the aurora's own two blobs (violet left, blue right) inside the row's
 * rounded rect, breathing and drifting towards each other and back (owner: "selected thread change
 * their design … good progress but not there yet" → the header's aurora, not a flat gradient).
 * Stepped like [aurora]; still when [animate] is false.
 */
@Composable
fun Modifier.auroraWash(animate: Boolean, cornerRadiusPx: Float, low: Float = 0.55f, high: Float = 1f): Modifier {
    val steps = 60
    var level by remember { mutableIntStateOf(steps / 2) }
    val run = animate && !Motion.reduced
    LaunchedEffect(run) {
        if (!run) return@LaunchedEffect
        while (true) withFrameNanos { nanos ->
            val period = 5_200.0
            val phase = ((nanos / 1_000_000.0) % period) / period
            val tri = if (phase < 0.5) phase * 2 else 2 - phase * 2
            val q = (tri * steps).toInt().coerceIn(0, steps)
            if (q != level) level = q
        }
    }
    return this.drawBehind {
        val t = level / steps.toFloat()
        val e = t * t * (3f - 2f * t)
        val k = low + (high - low) * e            // breath
        val w = size.width
        val h = size.height
        val corner = androidx.compose.ui.geometry.CornerRadius(cornerRadiusPx, cornerRadiusPx)
        // A quiet floor so the row reads as one surface even between the blobs.
        drawRoundRect(AuroraBlue.copy(alpha = 0.07f * k), cornerRadius = corner)
        val c1 = Offset(w * (0.12f + 0.16f * e), h * 0.55f)
        val c2 = Offset(w * (0.82f - 0.16f * e), h * 0.45f)
        val r = w * 0.42f
        drawRoundRect(Brush.radialGradient(listOf(AuroraViolet.copy(alpha = 0.55f * k), AuroraViolet.copy(alpha = 0f)), c1, r), cornerRadius = corner)
        drawRoundRect(Brush.radialGradient(listOf(AuroraBlue.copy(alpha = 0.60f * k), AuroraBlue.copy(alpha = 0f)), c2, r), cornerRadius = corner)
    }
}
