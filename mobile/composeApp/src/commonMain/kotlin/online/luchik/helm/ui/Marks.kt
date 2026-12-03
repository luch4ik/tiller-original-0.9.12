package online.luchik.helm.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import kotlin.math.cos
import kotlin.math.sin
import kotlinx.coroutines.launch

/**
 * Tiller's mark: a ship's wheel, drawn the way Relay draws its handoff mark —
 * geometry, no glyph fonts. It turns, slowly, while the machine works.
 */
@Composable
fun TillerMark(
    modifier: Modifier = Modifier,
    active: Boolean = false,
    tint: Color = MaterialTheme.colorScheme.primary,
) {
    val emphasis by animateFloatAsState(
        targetValue = if (active) 1f else 0.72f,
        animationSpec = Motion.specOrSnap(tween(180)),
        label = "tiller-mark-emphasis",
    )
    val animate = active && !Motion.reduced
    val spin = remember { Animatable(0f) }
    val ripple = remember { Animatable(-1f) }
    LaunchedEffect(active, Motion.reduced) {
        if (!animate) {
            spin.snapTo(0f)
            ripple.snapTo(-1f)
            return@LaunchedEffect
        }
        kotlinx.coroutines.coroutineScope {
            launch {
                while (true) {
                    spin.animateTo(360f, tween(9_000, easing = LinearEasing))
                    spin.snapTo(0f)
                }
            }
            launch {
                while (true) {
                    ripple.animateTo(1f, tween(1_800, easing = LinearEasing))
                    ripple.snapTo(0f)
                }
            }
        }
    }
    val cutout = MaterialTheme.colorScheme.surface

    Canvas(modifier) {
        val color = tint.copy(alpha = emphasis)
        val c = Offset(size.width / 2f, size.height / 2f)
        val rim = size.minDimension * 0.34f
        val stroke = size.minDimension * 0.09f

        if (ripple.value >= 0f) {
            val r = size.minDimension * (0.2f + ripple.value * 0.32f)
            drawCircle(color.copy(alpha = (1f - ripple.value) * 0.3f), r, c, style = Stroke(stroke * 0.5f))
        }
        rotate(spin.value, pivot = c) {
            drawCircle(color, rim, c, style = Stroke(stroke))
            // Handles: six spokes reaching past the rim, the sailor's grip.
            for (i in 0 until 6) {
                val angle = i * 60f * (kotlin.math.PI.toFloat() / 180f)
                val dir = Offset(cos(angle), sin(angle))
                drawLine(
                    color,
                    start = c + dir * (rim * 0.35f),
                    end = c + dir * (size.minDimension * 0.485f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
            }
        }
        // The hub holds still — course changes, the helm's centre doesn't.
        drawCircle(color, size.minDimension * 0.17f, c)
        drawCircle(cutout, size.minDimension * 0.075f, c)
    }
}
