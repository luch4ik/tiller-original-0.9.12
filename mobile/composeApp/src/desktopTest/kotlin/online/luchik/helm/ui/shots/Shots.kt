package online.luchik.helm.ui.shots

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import java.io.File
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.jetbrains.skia.EncodedImageFormat
import org.jetbrains.skia.Image
import online.luchik.helm.ui.LocalSheetHost
import online.luchik.helm.ui.Palette
import online.luchik.helm.ui.SheetHost
import online.luchik.helm.ui.TillerTheme

/** A device-shaped viewport. */
internal data class Viewport(val widthDp: Int, val heightDp: Int, val density: Float) {
    val widthPx get() = (widthDp * density).toInt()
    val heightPx get() = (heightDp * density).toInt()
}

/** Galaxy S23+ (1080 × 2340 px at 2.625) and the ~480 dp-tall Android Auto display. */
internal val Phone = Viewport(412, 892, 2.625f)
internal val Car = Viewport(800, 480, 1.5f)

/**
 * Headless renders of real composables, for before/after captures and frame strips.
 *
 * Everything — composition, effects, the helm session's coroutines — runs on one thread, so a
 * capture is deterministic: effects run only while the shooter waits, and animations advance only
 * with the frame clock it passes to [ImageComposeScene.render].
 */
internal object Shots {
    /** Output directory; null (the default in CI) means render and assert, write nothing. */
    val dir: File? = System.getenv("TILLER_UI_SHOTS")?.takeIf { it.isNotBlank() }?.let { File(it).apply { mkdirs() } }

    val enabled get() = dir != null

    fun <T> onUiThread(block: suspend CoroutineScope.() -> T): T {
        val executor = Executors.newSingleThreadExecutor { Thread(it, "shots-ui").apply { isDaemon = true } }
        val dispatcher = executor.asCoroutineDispatcher()
        try {
            return runBlocking(dispatcher, block)
        } finally {
            dispatcher.close()
        }
    }

    fun write(name: String, image: Image) {
        val out = dir ?: return
        val data = image.encodeToData(EncodedImageFormat.PNG) ?: error("could not encode $name")
        File(out, "$name.png").writeBytes(data.bytes)
    }
}

/** One live scene: render frames, wait for effects, poke it with a finger. */
@OptIn(ExperimentalComposeUiApi::class)
internal class Stage(
    val viewport: Viewport,
    host: SheetHost,
    scope: CoroutineScope,
    content: @Composable () -> Unit,
) : AutoCloseable {
    private var clockNanos = 0L
    private val scene = ImageComposeScene(
        viewport.widthPx, viewport.heightPx, Density(viewport.density), LayoutDirection.Ltr,
        // The dispatcher only: the scene's recomposer must not become a child of the test's job.
        scope.coroutineContext.minusKey(Job),
    ) {
        TillerTheme {
            CompositionLocalProvider(LocalSheetHost provides host) {
                Box(Modifier.fillMaxSize().background(Palette.Canvas)) { content() }
            }
        }
    }

    /** Advance the frame clock by [ms] (rendering every ~16 ms) while effects get real time to run. */
    suspend fun advance(ms: Long, realMs: Long = ms): Image {
        var left = ms
        var image = render()
        val frames = (ms / 16).coerceAtLeast(1)
        val wait = (realMs / frames).coerceAtLeast(1)
        while (left > 0) {
            val step = minOf(16L, left)
            clockNanos += step * 1_000_000
            left -= step
            delay(wait)
            image = render()
        }
        return image
    }

    /** Let network and effects settle with animations finishing (frame clock and wall clock together). */
    suspend fun settle(ms: Long = 1_500): Image = advance(ms, ms)

    fun render(): Image {
        Snapshot.sendApplyNotifications()
        return scene.render(clockNanos)
    }

    fun press(xDp: Float, yDp: Float) = pointer(PointerEventType.Press, xDp, yDp)
    fun move(xDp: Float, yDp: Float) = pointer(PointerEventType.Move, xDp, yDp)
    fun release(xDp: Float, yDp: Float) = pointer(PointerEventType.Release, xDp, yDp)

    private fun pointer(type: PointerEventType, xDp: Float, yDp: Float) {
        scene.sendPointerEvent(
            eventType = type,
            position = Offset(xDp * viewport.density, yDp * viewport.density),
            timeMillis = clockNanos / 1_000_000,
            type = PointerType.Touch,
        )
    }

    override fun close() = scene.close()
}
