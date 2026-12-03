package online.luchik.helm.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import kotlin.math.sin

/**
 * swww-style liquid screen transition: a near-black veil with a wavy,
 * sage-lit frontier sweeps across the surface while the content underneath
 * swaps. Purely decorative — it never consumes input and only exists while
 * the sweep runs. On Android the veil is a real AGSL wallpaper-shader; other
 * targets draw the same wave as a path (fluidVeilBrush returns null there).
 */

/**
 * One source, three targets — the same arrangement [RIPPLE_SHADER_SRC] already
 * uses. This lived in the Android actual until 2026-09-04, which is why iOS and
 * desktop drew the path fallback for a shader that has nothing Android-specific
 * in it: two sines, a smoothstep, two exps, no loops, no `content.eval`.
 */
internal const val VEIL_SHADER_SRC = """
uniform float2 uRes;
uniform float uProg;
uniform float uTime;
layout(color) uniform half4 uAccent;

half4 main(float2 frag) {
    float2 uv = frag / uRes;
    float amp = 0.04 + 0.012 * sin(uTime * 1.7);
    float w = sin(uv.y * 7.0 + uTime * 2.3) * 0.7
            + sin(uv.y * 17.0 - uTime * 3.7 + 1.7) * 0.3;
    float x = uv.x + w * amp;

    // A wide edge ramp, not a 12px cut: the frontier has to be a band of
    // light you can watch travel, not a hairline on a black slab.
    float mask;
    float d;
    if (uProg < 0.5) {
        float head = uProg * 2.0 * 1.14 - 0.07;
        // Reversed smoothstep edges are undefined in SkSL/GLSL. Inverting a
        // forward ramp is the portable equivalent of the intended right-to-
        // left mask and preserves the same 0.055-wide frontier.
        mask = 1.0 - smoothstep(head - 0.055, head, x);
        d = abs(x - head);
    } else {
        float tail = (uProg - 0.5) * 2.0 * 1.14 - 0.07;
        mask = smoothstep(tail, tail + 0.055, x);
        d = abs(x - tail);
    }

    // Liquid body: tinted glass, never a solid slab. The old body was opaque
    // near-black (alpha 1 behind the frontier), so the sweep read as a black
    // wipe on device no matter how bright the glow got — the content behind
    // it has to stay legible for the motion to read as liquid at all.
    half3 base = uAccent.rgb * 0.048;
    base += 0.008 * sin(uv.x * 9.0 + uv.y * 6.0 + uTime * 2.0);

    // Desaturated sage light hugging the frontier: a broad travelling band
    // core right on the wave, so the leading edge is legible even at 12fps.
    float band = exp(-d * 7.0);
    float core = exp(-d * 34.0);
    half3 col = base
              + uAccent.rgb * 0.65 * band * 0.34
              + uAccent.rgb * core * 0.45;

    // Preserve hue if future tuning pushes the peak out of gamut.
    half peak = max(col.r, max(col.g, col.b));
    col *= min(half(1.0), half(0.92) / max(peak, half(0.0001)));

    // Body tops out translucent; only the frontier itself goes near-opaque.
    float alpha = mask * (0.12 + 0.22 * band);
    return half4(col * alpha, alpha);
}
"""

/** Platform shader for the veil; null → the wavy-path fallback. */
internal expect fun fluidVeilBrush(
    progress: Float,
    timeSec: Float,
    width: Float,
    height: Float,
): Brush?

/** Overlay this inside a Box; re-runs the sweep whenever [trigger] changes. */
@Composable
fun FluidVeil(trigger: Any?, modifier: Modifier = Modifier) {
    // Off (owner, 2026-09-19 20:1x): the thread-switch sweep read as decoration. The shader stays for
    // ShaderCompileTest and VeilRenderTest; nothing draws.
}

private fun wave(unitY: Float, t: Float): Float =
    sin(unitY * 7f + t * 2.3f) * 0.7f + sin(unitY * 17f - t * 3.7f + 1.7f) * 0.3f

/** The same sweep drawn with a Path — targets without runtime shaders. */
private fun DrawScope.drawVeilFallback(p: Float, t: Float) {
    val base = Palette.Surface
    val sage = Palette.Accent
    val cover = p < 0.5f
    val q = (if (cover) p * 2f else (p - 0.5f) * 2f).coerceIn(0f, 1f)
    val frontierX = (q * 1.14f - 0.07f) * size.width
    val amp = size.width * 0.04f
    val steps = 48

    fun frontier(i: Int): Offset {
        val y = size.height * i / steps
        return Offset(frontierX + wave(y / size.height, t) * amp, y)
    }

    val veil = Path()
    val edge = Path()
    if (cover) {
        veil.moveTo(0f, 0f)
        for (i in 0..steps) {
            val point = frontier(i)
            veil.lineTo(point.x, point.y)
            if (i == 0) edge.moveTo(point.x, point.y) else edge.lineTo(point.x, point.y)
        }
        veil.lineTo(0f, size.height)
    } else {
        veil.moveTo(size.width, 0f)
        for (i in 0..steps) {
            val point = frontier(i)
            veil.lineTo(point.x, point.y)
            if (i == 0) edge.moveTo(point.x, point.y) else edge.lineTo(point.x, point.y)
        }
        veil.lineTo(size.width, size.height)
    }
    veil.close()
    // Translucent body + a two-pass frontier (wide haze under a bright core),
    // matching the AGSL veil: an opaque slab reads as a black wipe, not liquid.
    drawPath(veil, base.copy(alpha = 0.12f))
    drawPath(edge, sage.copy(alpha = 0.08f), style = Stroke(width = 14.dp.toPx()))
    drawPath(edge, sage.copy(alpha = 0.28f), style = Stroke(width = 1.dp.toPx()))
}
