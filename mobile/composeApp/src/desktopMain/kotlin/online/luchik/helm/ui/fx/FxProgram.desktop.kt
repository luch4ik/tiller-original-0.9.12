package online.luchik.helm.ui.fx

import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.RenderEffect
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.asComposeRenderEffect
import org.jetbrains.skia.ImageFilter
import org.jetbrains.skia.RuntimeEffect
import org.jetbrains.skia.RuntimeShaderBuilder

/*
 * Skiko actual. Byte-for-byte the same on desktop and iOS, as with Ripple and
 * FluidVeil: sharing it would need a skikoMain intermediate source set, and the
 * iOS targets still cannot be compiled here to prove that build-graph change.
 */
actual class FxProgram actual constructor(actual val name: String, source: String) {
    private val effect: RuntimeEffect? = runCatching { RuntimeEffect.makeForShader(source) }
        .onFailure { System.err.println("TillerFx $name: SkSL failed to compile — fallback drawing: $it") }
        .getOrNull()

    actual val available: Boolean get() = effect != null

    private fun builder(uniforms: FxUniforms): RuntimeShaderBuilder? {
        val e = effect ?: return null
        val b = RuntimeShaderBuilder(e)
        for ((key, v) in uniforms.floats) when (v.size) {
            1 -> b.uniform(key, v[0])
            2 -> b.uniform(key, v[0], v[1])
            3 -> b.uniform(key, v[0], v[1], v[2])
            else -> b.uniform(key, v[0], v[1], v[2], v[3])
        }
        for ((key, c) in uniforms.colors) b.uniform(key, c.red, c.green, c.blue, c.alpha)
        return b
    }

    actual fun brush(uniforms: FxUniforms): Brush? = builder(uniforms)?.let { ShaderBrush(it.makeShader()) }

    actual fun renderEffect(uniforms: FxUniforms, child: String): RenderEffect? =
        builder(uniforms)?.let { ImageFilter.makeRuntimeShader(it, child, null).asComposeRenderEffect() }
}
