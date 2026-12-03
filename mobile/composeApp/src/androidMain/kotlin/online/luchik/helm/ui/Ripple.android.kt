package online.luchik.helm.ui

import android.graphics.RuntimeShader
import androidx.compose.ui.graphics.toArgb
import android.os.Build
import android.util.Log
import androidx.compose.ui.graphics.RenderEffect
import androidx.compose.ui.graphics.asComposeRenderEffect

private const val TAG = "TillerFx"

// A shader that fails to compile must say so. This used to be a bare
// `.getOrNull()`: an AGSL error left the effect null forever, every ripple
// silently became a no-op, and nothing anywhere reported it — the same
// species of silent pass as gfxinfo banking a green over zero frames.
private val rippleShader: RuntimeShader? by lazy {
    when {
        Build.VERSION.SDK_INT < 33 -> {
            Log.i(TAG, "ripple: RuntimeShader needs API 33+, this is ${Build.VERSION.SDK_INT} — refraction off")
            null
        }
        else -> runCatching { RuntimeShader(RIPPLE_SHADER_SRC) }
            .onFailure { Log.e(TAG, "ripple: AGSL failed to compile — refraction is off", it) }
            .onSuccess { Log.i(TAG, "ripple: AGSL compiled, refraction active") }
            .getOrNull()
    }
}

// The shader instance is reused across frames (recompiling one per frame would
// cost far more than the effect is worth); createRuntimeShaderEffect snapshots
// the uniforms into the filter, so the values set here belong to this frame.
internal actual fun rippleRenderEffect(
    progress: Float,
    centerX: Float,
    centerY: Float,
    width: Float,
    height: Float,
    amplitudePx: Float,
    swellPx: Float,
    gain: Float,
): RenderEffect? {
    val shader = rippleShader ?: return null
    shader.setColorUniform("uAccent", Palette.Accent.toArgb())
    if (width <= 0f || height <= 0f || swellPx <= 0f) return null
    shader.setFloatUniform("uResolution", width, height)
    shader.setFloatUniform("uCenter", centerX, centerY)
    shader.setFloatUniform("uProgress", progress)
    shader.setFloatUniform("uAmp", amplitudePx)
    shader.setFloatUniform("uSwell", swellPx)
    shader.setFloatUniform("uGain", gain)
    return android.graphics.RenderEffect
        .createRuntimeShaderEffect(shader, "content")
        .asComposeRenderEffect()
}
