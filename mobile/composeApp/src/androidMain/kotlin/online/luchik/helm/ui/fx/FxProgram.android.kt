package online.luchik.helm.ui.fx

import android.graphics.RuntimeShader
import android.os.Build
import android.util.Log
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.RenderEffect
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.toArgb

private const val TAG = "TillerFx"

actual class FxProgram actual constructor(actual val name: String, source: String) {
    // Loud on failure, like the veil and the ripple: a silent null here would
    // downgrade every instance to the fallback for the life of the process.
    private val shader: RuntimeShader? = when {
        Build.VERSION.SDK_INT < 33 -> {
            Log.i(TAG, "$name: RuntimeShader needs API 33+, this is ${Build.VERSION.SDK_INT} — fallback drawing")
            null
        }
        else -> runCatching { RuntimeShader(source) }
            .onFailure { Log.e(TAG, "$name: AGSL failed to compile — fallback drawing", it) }
            .onSuccess { Log.i(TAG, "$name: AGSL compiled") }
            .getOrNull()
    }

    actual val available: Boolean get() = shader != null

    private fun apply(uniforms: FxUniforms): RuntimeShader? {
        val s = shader ?: return null
        for ((key, v) in uniforms.floats) when (v.size) {
            1 -> s.setFloatUniform(key, v[0])
            2 -> s.setFloatUniform(key, v[0], v[1])
            3 -> s.setFloatUniform(key, v[0], v[1], v[2])
            else -> s.setFloatUniform(key, v[0], v[1], v[2], v[3])
        }
        for ((key, c) in uniforms.colors) s.setColorUniform(key, c.toArgb())
        return s
    }

    actual fun brush(uniforms: FxUniforms): Brush? = apply(uniforms)?.let(::ShaderBrush)

    actual fun renderEffect(uniforms: FxUniforms, child: String): RenderEffect? =
        apply(uniforms)?.let { android.graphics.RenderEffect.createRuntimeShaderEffect(it, child).asComposeRenderEffect() }
}
