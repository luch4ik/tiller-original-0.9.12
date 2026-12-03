package online.luchik.helm.ui

import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ShaderBrush
import org.jetbrains.skia.RuntimeEffect
import org.jetbrains.skia.RuntimeShaderBuilder

/**
 * The same veil as Android, through Skiko. CMP renders iOS with Skia, not
 * SwiftUI, so this is the same code path as desktop.
 *
 * (Byte-for-byte the desktop impl, as with Ripple: sharing it would need a
 * skikoMain intermediate source set, and this repo still cannot compile the iOS
 * targets to prove such a build-graph change safe.)
 */
private val veilEffect: RuntimeEffect? by lazy {
    runCatching { RuntimeEffect.makeForShader(VEIL_SHADER_SRC) }
        .onFailure { println("TillerFx veil: SkSL failed to compile — path fallback: $it") }
        .getOrNull()
}

internal actual fun fluidVeilBrush(
    progress: Float,
    timeSec: Float,
    width: Float,
    height: Float,
): Brush? {
    val effect = veilEffect ?: return null
    if (width <= 0f || height <= 0f) return null
    val builder = RuntimeShaderBuilder(effect)
    val accent = Palette.Accent
    builder.uniform("uAccent", accent.red, accent.green, accent.blue, accent.alpha)
    builder.uniform("uRes", width, height)
    builder.uniform("uProg", progress)
    builder.uniform("uTime", timeSec)
    return ShaderBrush(builder.makeShader())
}
