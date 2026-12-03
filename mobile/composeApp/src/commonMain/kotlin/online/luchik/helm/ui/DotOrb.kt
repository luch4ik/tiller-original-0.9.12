package online.luchik.helm.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import online.luchik.helm.voice.DotOrbEngine
import online.luchik.helm.voice.OrbSignal
import online.luchik.helm.voice.OrbState
import online.luchik.helm.voice.OrbVariant

/** Approximately 60 fps cap, with slack for display-clock jitter. */
private const val FRAME_INTERVAL_NANOS = 15_000_000L

/** A stall (resume, GC pause) advances the clock by at most this — no catch-up leap. */
private const val MAX_DT_SECONDS = 0.05f

/**
 * The voice orb as a lattice of dots; [DotOrbEngine] does the maths, this draws it.
 *
 * Draw-phase only: each frame lands in a state that only the [Canvas] draw lambda
 * reads, so the composer or the voice stage never recomposes per frame. One
 * [LaunchedEffect] runs the clock. [paused] stops it (off-screen, background);
 * [active] = false or reduced motion parks a still frame without consulting the meter.
 * The engine is rebuilt when [size], [variant], [accent] or [compact] change,
 * because the lattice, palette and pixel scale are baked at construction.
 */
@Composable
fun DotOrb(
    state: OrbState,
    levels: () -> OrbSignal,
    size: Dp,
    modifier: Modifier = Modifier,
    variant: OrbVariant = OrbVariant.Tint,
    accent: Color = Palette.Accent,
    compact: Boolean = false,
    active: Boolean = true,
    paused: Boolean = false,
    contentDescription: String? = null,
) {
    // Build in logical pixels: a 3x screen must not create nine times as many dots.
    val sizePx = size.value
    val accentRgb = accent.toArgb() and 0xFFFFFF
    val engine = remember(sizePx, variant, accentRgb, compact) {
        DotOrbEngine(size = sizePx, compact = compact, variant = variant, accentRgb = accentRgb)
    }
    // Read only inside the draw lambda below — a new frame invalidates the Canvas, nothing else.
    val frame = remember(engine) { mutableStateOf(engine.frame) }
    val targetState by rememberUpdatedState(if (active) state else OrbState.Idle)
    val meter by rememberUpdatedState(levels)
    val meterActive by rememberUpdatedState(active)

    val reduced = Motion.reduced
    LaunchedEffect(engine, paused, active, state, reduced) {
        if (paused) return@LaunchedEffect
        if (reduced || !active || state == OrbState.Idle) {
            engine.state = targetState
            repeat(90) { engine.step(1f / 30f, OrbSignal()) }
            frame.value = engine.frame
            return@LaunchedEffect
        }
        var last = 0L
        while (true) withFrameNanos { now ->
            if (last != 0L && now - last < FRAME_INTERVAL_NANOS) return@withFrameNanos
            val dt = if (last == 0L) 0f else ((now - last) / 1e9f).coerceAtMost(MAX_DT_SECONDS)
            last = now
            // Only a change reaches the engine: its setter re-fires the Interrupted snap on every set.
            if (engine.state != targetState) engine.state = targetState
            val signal = if (meterActive) meter() else OrbSignal()
            engine.step(dt, signal)
            frame.value = engine.frame
        }
    }

    val description = contentDescription
    Canvas(
        modifier
            .size(size)
            .then(if (description != null) Modifier.semantics { this.contentDescription = description } else Modifier),
    ) {
        // Engine pixels → canvas pixels; identity unless a parent constrained us.
        val scale = this.size.minDimension / engine.size
        for (dot in frame.value) {
            drawCircle(
                color = Color(dot.red / 255f, dot.green / 255f, dot.blue / 255f, dot.alpha),
                radius = dot.r * scale,
                center = Offset(dot.x * scale, dot.y * scale),
            )
        }
    }
}
