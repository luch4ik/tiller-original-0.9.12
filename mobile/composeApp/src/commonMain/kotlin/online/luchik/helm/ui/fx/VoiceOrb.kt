package online.luchik.helm.ui.fx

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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import online.luchik.helm.ui.DotOrb
import online.luchik.helm.ui.Motion
import online.luchik.helm.ui.Palette
import online.luchik.helm.voice.OrbDrive
import online.luchik.helm.voice.OrbFrameParams
import online.luchik.helm.voice.OrbSignal
import online.luchik.helm.voice.OrbState
import online.luchik.helm.voice.OrbVariant

/** 60 fps cap with slack for clock jitter — voice feedback wants the responsiveness; the layer is tiny. */
private const val FRAME_INTERVAL_NANOS = 15_000_000L
private const val MAX_DT_SECONDS = 0.05f

/**
 * The voice orb. Draws the shader lattice where runtime shaders exist, and
 * falls back to the CPU dot lattice ([DotOrb]) where they do not — same
 * props, same behaviour table, same clock discipline, so call sites and
 * states read identically on every device.
 */
@Composable
fun VoiceOrb(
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
    if (!FxPrograms.orb.available) {
        DotOrb(state, levels, size, modifier, variant, accent, compact, active, paused, contentDescription)
        return
    }
    val drive = remember { OrbDrive() }
    val frame = remember { mutableStateOf<OrbFrameParams?>(null) }
    val targetState by rememberUpdatedState(if (active) state else OrbState.Idle)
    val meter by rememberUpdatedState(levels)
    val meterActive by rememberUpdatedState(active)
    val reduced = Motion.reduced

    LaunchedEffect(paused, active, state, reduced) {
        if (paused) return@LaunchedEffect
        if (reduced || !active || state == OrbState.Idle) {
            drive.state = targetState
            var params: OrbFrameParams? = null
            repeat(90) { params = drive.step(1f / 30f, OrbSignal()) }
            frame.value = params
            return@LaunchedEffect
        }
        var last = 0L
        while (true) withFrameNanos { now ->
            if (last != 0L && now - last < FRAME_INTERVAL_NANOS) return@withFrameNanos
            val dt = if (last == 0L) 0f else ((now - last) / 1e9f).coerceAtMost(MAX_DT_SECONDS)
            last = now
            if (drive.state != targetState) drive.state = targetState
            frame.value = drive.step(dt, if (meterActive) meter() else OrbSignal())
        }
    }

    val description = contentDescription
    Canvas(
        modifier
            .size(size)
            .then(if (description != null) Modifier.semantics { this.contentDescription = description } else Modifier),
    ) {
        val p = frame.value ?: return@Canvas
        val w = this.size.width
        val h = this.size.height
        if (w <= 0f || h <= 0f) return@Canvas
        val brush = FxPrograms.orb.brush(
            FxUniforms()
                .float2("uRes", w, h)
                .float("uTime", p.time)
                .float("uDp", density)
                .float("uCompact", if (compact) 1f else 0f)
                .color("uAccent", accent)
                .float4("uB0", p.radius, p.tilt, p.breath, p.wave)
                .float4("uB1", p.ripIn, p.ripOut, p.scan, p.ring)
                .float4("uB2", p.depthInk, p.base, p.snap, p.spin)
                .float4("uLev", p.input, p.output, p.low, p.mid)
                .float4("uLev2", p.high, p.inputLow, p.inputMid, p.inputHigh),
        ) ?: return@Canvas
        drawRect(brush)
    }
}
