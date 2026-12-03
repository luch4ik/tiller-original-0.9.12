package online.luchik.helm.ui

import androidx.compose.ui.graphics.RenderEffect
import androidx.compose.ui.graphics.asComposeRenderEffect
import org.jetbrains.skia.ImageFilter
import org.jetbrains.skia.RuntimeEffect
import org.jetbrains.skia.RuntimeShaderBuilder

// Loud, like the Android side. A bare `.getOrNull()` here meant an SkSL error
// disabled every ripple on this target forever with nothing reported anywhere —
// the effect and the diagnosis both vanish, and the shader looks "fine".
// (Byte-for-byte the desktop impl; sharing it would need a skikoMain
// intermediate source set, and this repo cannot compile the iOS targets to
// prove such a build-graph change safe.)
private val rippleEffect: RuntimeEffect? by lazy {
    runCatching { RuntimeEffect.makeForShader(RIPPLE_SHADER_SRC) }
        .onFailure { println("TillerFx ripple: SkSL failed to compile — refraction is off: $it") }
        .getOrNull()
}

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
    val effect = rippleEffect ?: return null
    if (width <= 0f || height <= 0f || swellPx <= 0f) return null
    val builder = RuntimeShaderBuilder(effect)
    val accent = Palette.Accent
    builder.uniform("uAccent", accent.red, accent.green, accent.blue, accent.alpha)
    builder.uniform("uResolution", width, height)
    builder.uniform("uCenter", centerX, centerY)
    builder.uniform("uProgress", progress)
    builder.uniform("uAmp", amplitudePx)
    builder.uniform("uSwell", swellPx)
    builder.uniform("uGain", gain)
    return ImageFilter.makeRuntimeShader(builder, "content", null).asComposeRenderEffect()
}
