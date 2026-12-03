package online.luchik.helm.ui.fx

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import online.luchik.helm.ui.Motion
import online.luchik.helm.ui.Palette

/** The develop takes this long — the plate's grain clears as the picture arrives. */
private const val REVEAL_MS = 720

/**
 * Wraps a freshly loaded picture and develops it out of the plate: one shot
 * per [key], a RenderEffect sampling the content for 720 ms, then null (no
 * offscreen layer once it has landed). Reduce-motion and platforms without
 * runtime shaders show the picture at once.
 */
@Composable
fun DevelopReveal(key: Any?, content: @Composable () -> Unit) {
    // Off (owner, 2026-09-19 20:1x): pictures land plainly. The program stays for the tests.
    content()
}
