package online.luchik.helm.ui.fx

import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RenderEffect

/**
 * Uniform values for one frame. Floats carry 1–4 components; colors are set
 * through the platform's colour-managed path (`layout(color)` uniforms).
 * Built fresh per frame — it is a handful of small arrays, not an allocation
 * problem at 30 fps on a bounded layer.
 */
class FxUniforms {
    internal val floats = LinkedHashMap<String, FloatArray>()
    internal val colors = LinkedHashMap<String, Color>()

    fun float(name: String, a: Float) = apply { floats[name] = floatArrayOf(a) }
    fun float2(name: String, a: Float, b: Float) = apply { floats[name] = floatArrayOf(a, b) }
    fun float3(name: String, a: Float, b: Float, c: Float) = apply { floats[name] = floatArrayOf(a, b, c) }
    fun float4(name: String, a: Float, b: Float, c: Float, d: Float) = apply { floats[name] = floatArrayOf(a, b, c, d) }
    fun color(name: String, color: Color) = apply { colors[name] = color }
}

/**
 * One compiled runtime shader, shared by every frame and every instance that
 * uses the same source — compiling AGSL/SkSL per frame costs more than the
 * effect is worth. On Android this is a [android.graphics.RuntimeShader]
 * (API 33+, else [available] is false and callers draw their fallback); on
 * desktop and iOS a Skiko RuntimeEffect.
 *
 * A compile failure is loud (logged once) and degrades to `null` rather than
 * crashing: the veil and the orb both have a tier-0 drawing to fall back to.
 * `ShaderCompileTest`-style tests compile every source through Skia so a
 * syntax error cannot ship unseen.
 */
expect class FxProgram(name: String, source: String) {
    val name: String
    /** False when this device cannot run runtime shaders or the source failed to compile. */
    val available: Boolean
    /** A brush painting the program over the drawn rect; null when unavailable. */
    fun brush(uniforms: FxUniforms): Brush?
    /** The program as a render effect sampling the layer it wraps as `uniform shader <child>`. */
    fun renderEffect(uniforms: FxUniforms, child: String = "content"): RenderEffect?
}

/** Lazily compiled programs, one per source; the veil and the orb look them up by kind. */
object FxPrograms {
    val image by lazy { FxProgram("gen-image", GenShaders.IMAGE) }
    val video by lazy { FxProgram("gen-video", GenShaders.VIDEO) }
    val music by lazy { FxProgram("gen-music", GenShaders.MUSIC) }
    val speech by lazy { FxProgram("gen-speech", GenShaders.SPEECH) }
    val model by lazy { FxProgram("gen-model", GenShaders.MODEL) }
    val reveal by lazy { FxProgram("gen-reveal", GenShaders.REVEAL) }
    val orb by lazy { FxProgram("voice-orb", OrbShader.SOURCE) }
    val backdrop by lazy { FxProgram("backdrop", BackdropShader.SOURCE) }
}
