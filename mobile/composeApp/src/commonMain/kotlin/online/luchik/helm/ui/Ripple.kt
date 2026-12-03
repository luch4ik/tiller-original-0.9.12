package online.luchik.helm.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.RenderEffect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.min
import kotlin.math.sqrt

/**
 * The pond ripple as a hero moment: one refraction swell travels out from the
 * event's origin and is gone. RenderEffect is null at rest (no offscreen
 * layer), the whole thing is silent under reduce-motion, and platforms without
 * runtime shaders simply skip it — the tier-0 Canvas rings still carry the
 * event.
 *
 * One AGSL/SkSL source serves Android (RuntimeShader) and Skiko targets
 * (RuntimeShaderBuilder). Every dimension is a uniform computed from [RippleSpec]
 * against the *measured layer*, so the three platform files hold no numbers.
 *
 * ## Why one swell and not a ripple pattern
 *
 * The first cut used `sin(d * 2PI/64px) * exp(-|d|/130px)` with a 22px
 * amplitude, hardcoded identically in all three platform files. Measured on
 * device (S23+, 450dpi) that is a peak *strain* — the derivative of the
 * displacement along the radius — of `22 * 2PI/64 = 2.16`. Strain above 1.0
 * means the sampling map folds back on itself: neighbouring pixels swap order
 * and the image is not bent but shredded. Frame captures of the settings row
 * and the composer showed exactly that: glyphs torn into blobs, four or five
 * hard concentric arcs on screen at once reading as banding, not water.
 *
 * So the wavelength — not the amplitude — was the bug. This version drops the
 * separate wavelength/falloff pair for a single [RippleSpec.swell]: the wave is
 * one crest and one trough (a gaussian derivative), so a ring *pattern* is not
 * expressible. Peak strain is `2.33 * amplitude / swell`; the presets sit near
 * 0.17, which bends text legibly instead of destroying it.
 */
internal const val RIPPLE_SHADER_SRC = """
uniform shader content;
uniform float2 uResolution;
uniform float2 uCenter;
uniform float  uProgress;
uniform float  uAmp;
uniform float  uSwell;
uniform float  uGain;
layout(color) uniform half4 uAccent;

half4 main(float2 p) {
    // Distance from the centre to the farthest corner — not the layer's
    // diagonal, which is only right when the centre sits on a corner. With a
    // centred origin the diagonal overshoots by ~40%, and the animation spends
    // that share of its duration pushing a wave that has already left the
    // layer: measured 627ms of motion out of a 900ms unlock before this.
    // The 2x tail lets the trailing half of the swell clear as well.
    float2 far   = max(uCenter, uResolution - uCenter);
    float reach  = length(far) + uSwell * 2.0;
    float front  = uProgress * reach;
    float dist   = distance(p, uCenter);
    float x      = (dist - front) / uSwell;

    // Derivative of a gaussian, normalised to +-1: exactly one crest and one
    // trough, no cusp at the wavefront (the old exp(-|d|) had one, which is
    // what drew the hard arc), and no ringing behind it.
    float wave = -2.33164 * x * exp(-x * x);
    float fade = 1.0 - uProgress * uProgress;

    float2 dir = dist > 1.0 ? (p - uCenter) / dist : float2(0.0);
    // Clamped so the edge of the layer smears rather than sampling the void:
    // an unclamped eval() pulls in transparent pixels and bites dark notches
    // out of the border.
    float2 at = clamp(p + dir * wave * uAmp * fade, float2(0.0), uResolution - 1.0);
    half4 c = content.eval(at);

    // A crest acts as a lens. On flat surfaces — the composer pill is a near
    // uniform dark fill, where displacing pixels is by definition a no-op —
    // this sheen is the *only* visible component, so it is its own parameter
    // rather than a fixed fraction of the displacement. Cubed because a caustic
    // is tighter than the swell that casts it: squared, it washed a third of
    // the pill in an even glow that read as "the pill got brighter" rather than
    // as something travelling. Scaled by alpha so it does not glow in the
    // layer's transparent margins — around the pill rather than on it.
    //
    // The min() is the other half of that: premultiplied output requires
    // rgb <= a, and scaling by c.a alone does not guarantee it. Peak
    // crest^3 * fade is 1.0, so the blue channel added 1.0 * uGain * c.a — at
    // Punctuation's gain of 0.22 that reaches 1.22 * c.a, which is not a valid
    // premultiplied colour. Opaque pixels clipped to white; the pill's
    // antialiased corners and the action circle's rim, where a is partial, got
    // the bright fringe that straight-alpha output always produces.
    float crest = max(wave, 0.0);
    half3 light = uAccent.rgb / max(max(uAccent.r, uAccent.g), max(uAccent.b, half(0.001)));
    half3 sheen = light * half(uGain * crest * crest * crest * fade) * c.a;
    c.rgb = min(c.rgb + sheen, half3(c.a));
    return c;
}
"""

/**
 * How a ripple reads, in density-independent units, resolved against whatever
 * layer it lands on. Call sites choose a preset; nothing about the wave is
 * baked into the platform files any more.
 *
 * @param amplitude peak displacement of the swell.
 * @param swell half-width of the travelling band. Also sets the strain:
 *   `2.33 * amplitude / swell` must stay well under 1.0 or the image folds.
 * @param gain brightness of the crest's sheen — the part that survives on flat
 *   fills with nothing to refract.
 * @param durationMs front-to-far-corner time. Defaults to [Motion.RIPPLE_MS] so
 *   the refraction and the tier-0 rings are the same event by construction.
 */
@Immutable
data class RippleSpec(
    val amplitude: Dp = 7.dp,
    val swell: Dp = 90.dp,
    val gain: Float = 0.22f,
    val durationMs: Int = Motion.RIPPLE_MS,
) {
    companion object {
        /** Event punctuation on a control-sized layer: the composer, a dock. */
        val Punctuation = RippleSpec()

        /** A settings row or card — smaller layer, proportionally shorter swell. */
        val Row = RippleSpec(amplitude = 6.dp, swell = 70.dp, gain = 0.16f)

        /**
         * Once-per-session hero across a whole surface (the gate unlock).
         * A full-screen RenderEffect is an offscreen pass proportional to the
         * surface — research/sonar-compose.md §4 says keep shaders off
         * full-screen layers, MOTION-RESEARCH.md allows short-lived hero
         * transitions. Both hold: this fires once, with nothing scrolling
         * under it, and never again for the life of the session.
         */
        val Surface = RippleSpec(amplitude = 9.dp, swell = 160.dp, gain = 0.10f, durationMs = 900)
    }
}

/** Platform refraction effect; null → no shader on this device, skip cleanly. */
internal expect fun rippleRenderEffect(
    progress: Float,
    centerX: Float,
    centerY: Float,
    width: Float,
    height: Float,
    amplitudePx: Float,
    swellPx: Float,
    gain: Float,
): RenderEffect?

/**
 * Wrap content; a change of [trigger] sends one refraction swell from [origin]
 * (a fraction of the box size) across it.
 */
@Composable
fun RippleReveal(
    trigger: Any?,
    modifier: Modifier = Modifier,
    origin: Offset = Offset(0.5f, 0.5f),
    spec: RippleSpec = RippleSpec.Punctuation,
    content: @Composable () -> Unit,
) {
    var last by remember { mutableStateOf(trigger) }
    val progress = remember { Animatable(1f) }
    LaunchedEffect(trigger, Motion.reduced) {
        if (Motion.reduced) {
            last = trigger
            progress.snapTo(1f)
            return@LaunchedEffect
        }
        if (last == trigger) return@LaunchedEffect
        last = trigger
        progress.snapTo(0f)
        // Linear: a wavefront travels at a constant speed and dies by losing
        // height, which is what `fade` does in the shader. Easing the front
        // instead made it look like it was pushing through treacle.
        progress.animateTo(1f, tween(spec.durationMs, easing = LinearEasing))
    }
    // Off (owner, 2026-09-19 20:1x): the send/unlock refraction read as decoration. The wrapper stays
    // so call sites did not move; the shader stays for ShaderCompileTest.
    Box(modifier) {
        content()
    }
}

