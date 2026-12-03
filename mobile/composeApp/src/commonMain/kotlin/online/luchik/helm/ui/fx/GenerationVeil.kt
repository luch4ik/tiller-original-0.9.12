package online.luchik.helm.ui.fx

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import online.luchik.helm.state.GenKind
import online.luchik.helm.ui.Motion
import online.luchik.helm.ui.Palette

/** ~30 fps: ambient states do not need more, and the layer is on screen for seconds to minutes. */
private const val FRAME_INTERVAL_NANOS = 32_000_000L

/** Under reduce-motion the veil parks on this frame — chosen so every kind shows its forms, not its noise. */
private const val STILL_TIME_SEC = 4.1f

/**
 * The generation-in-progress veil: a bounded media slot showing the shader
 * for [kind] while a generation runs. Sized like the artifact it stands in
 * for (image 4:3, video and model 16:9, music and speech as ribbons) so the
 * transcript does not jump when the result lands.
 *
 * Draw-phase only: the clock writes a float state that only the Canvas reads.
 * Reduce-motion parks a still frame with no clock. Where runtime shaders are
 * unavailable (Android < 13, a compile failure), a quiet slot with a slow
 * sweep stands in — the same shape, so layout is identical either way.
 */
@Composable
fun GenerationVeil(
    kind: GenKind,
    modifier: Modifier = Modifier,
    accent: Color = Palette.Accent,
    contentDescription: String? = null,
) {
    // Off (owner, 2026-09-19 20:1x): the generation veils read as slop on the phone. The programs stay
    // for the tests and the catalogue; nothing draws in the transcript.
}

private fun programFor(kind: GenKind): FxProgram = when (kind) {
    GenKind.Image -> FxPrograms.image
    GenKind.Video -> FxPrograms.video
    GenKind.Music -> FxPrograms.music
    GenKind.Speech -> FxPrograms.speech
    GenKind.Model -> FxPrograms.model
}

/** The footprint the finished artifact will most likely take. */
private fun slotShape(kind: GenKind): Modifier = when (kind) {
    GenKind.Image -> Modifier.aspectRatio(4f / 3f).heightIn(max = 300.dp)
    GenKind.Video, GenKind.Model -> Modifier.aspectRatio(16f / 9f).heightIn(max = 260.dp)
    GenKind.Music -> Modifier.height(72.dp)
    GenKind.Speech -> Modifier.height(56.dp)
}
