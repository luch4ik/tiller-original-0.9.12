package online.luchik.helm.ui

import android.graphics.RuntimeShader
import androidx.compose.ui.graphics.toArgb
import android.os.Build
import android.util.Log
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ShaderBrush

/**
 * AGSL veil — the real "wallpaper shader" feel: a soft double-sine frontier
 * with a mauve glow band, premultiplied so everything behind the veil shows
 * through untouched. API 33+; older devices take the path fallback.
 *
 * The source itself lives in FluidVeil.kt so the Skiko targets share it.
 */
private const val TAG = "TillerFx"

// Loud, like the ripple. This used to be a bare `.getOrNull()`: an AGSL error
// downgraded every thread switch to the path fallback for the life of the
// process and reported nothing anywhere, so the veil "worked" and the reason it
// looked wrong was unfindable. Same species of silent pass as gfxinfo banking a
// green over zero frames.
private val veilShader: RuntimeShader? by lazy {
    when {
        Build.VERSION.SDK_INT < 33 -> {
            Log.i(TAG, "veil: RuntimeShader needs API 33+, this is ${Build.VERSION.SDK_INT} — path fallback")
            null
        }
        else -> runCatching { RuntimeShader(VEIL_SHADER_SRC) }
            .onFailure { Log.e(TAG, "veil: AGSL failed to compile — path fallback", it) }
            .onSuccess { Log.i(TAG, "veil: AGSL compiled, liquid veil active") }
            .getOrNull()
    }
}

internal actual fun fluidVeilBrush(
    progress: Float,
    timeSec: Float,
    width: Float,
    height: Float,
): Brush? {
    val shader = veilShader ?: return null
    shader.setColorUniform("uAccent", Palette.Accent.toArgb())
    if (width <= 0f || height <= 0f) return null
    shader.setFloatUniform("uRes", width, height)
    shader.setFloatUniform("uProg", progress)
    shader.setFloatUniform("uTime", timeSec)
    return ShaderBrush(shader)
}
