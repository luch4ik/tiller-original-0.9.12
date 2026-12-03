package online.luchik.helm.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.MediaFetchResult
import online.luchik.helm.MAX_ATTACHMENT_BYTES
import online.luchik.helm.state.ItemState
import online.luchik.helm.state.contentText
import online.luchik.helm.state.shortenPath
import online.luchik.helm.state.str
import online.luchik.helm.state.stripShellWrapper

/** Shared transcript plumbing: item text extraction, media loading, diffs. */

// -------------------------------------------------------------- item text

fun imagePaths(raw: JsonObject?): List<String> {
    val content = raw?.get("content") as? JsonArray ?: return emptyList()
    return content.mapNotNull { part ->
        val obj = part as? JsonObject ?: return@mapNotNull null
        if (obj.str("type") == "localImage") obj.str("path") else null
    }
}

/** Best-effort primary text for the long-press menu. */
fun itemText(item: ItemState): String = when (item.type) {
    "userMessage" -> item.text.ifEmpty { contentText(item.raw) }
    "agentMessage", "plan" -> item.text
    "reasoning" -> (item.summary + item.content).joinToString("\n\n")
    "commandExecution", "tiller/term" -> listOfNotNull(
        item.raw?.str("command")?.let(::stripShellWrapper),
        item.output.ifBlank { null },
    ).joinToString("\n")
    "fileChange" -> (item.raw?.get("changes") as? JsonArray)
        ?.mapNotNull { (it as? JsonObject)?.str("path") }?.joinToString("\n") ?: ""
    "mcpToolCall", "dynamicToolCall" -> listOfNotNull(
        item.raw?.str("server") ?: item.raw?.str("namespace"),
        item.raw?.str("tool"),
    ).joinToString(" · ")
    "webSearch" -> item.raw?.str("query") ?: ""
    "imageView" -> item.raw?.str("path") ?: ""
    else -> item.text
}

// ------------------------------------------------------------------ media

/** Byte-budgeted LRU shared with inline artifacts — see [BitmapBudget]. */
private object MediaCache {
    fun get(path: String): ImageBitmap? = BitmapBudget.get("media:$path")
    fun put(path: String, bitmap: ImageBitmap) = BitmapBudget.put("media:$path", bitmap)
}

/** Transcript rows decode media to at most this many pixels on the long side. */
internal const val ROW_DECODE_MAX = 1024

/** The zoom viewer's decode bound; never cached, one viewer at a time. */
internal const val ZOOM_DECODE_MAX = 4096

@Composable
fun RemoteImage(client: HelmClient, path: String, modifier: Modifier = Modifier, zoomable: Boolean = false) {
    val cacheKey = client.mediaCacheKey(path)
    var bitmap by remember(client, path) { mutableStateOf(MediaCache.get(cacheKey)) }
    var failure by remember(client, path) { mutableStateOf<String?>(null) }
    var retry by remember(client, path) { mutableStateOf(0) }
    LaunchedEffect(client, path, retry) {
        if (bitmap == null) {
            failure = null
            val result = client.fetchMediaResult(path, MAX_ATTACHMENT_BYTES.toLong())
            val bytes = (result as? MediaFetchResult.Loaded)?.bytes
            val decoded = bytes?.let { decodeAttachmentBitmap(it, maxDimension = ROW_DECODE_MAX) }
            if (decoded != null) {
                MediaCache.put(cacheKey, decoded)
                bitmap = decoded
            } else {
                failure = (result as? MediaFetchResult.Unavailable)?.message
                    ?: "This image format could not be decoded. Try JPEG or PNG."
            }
        }
    }
    // Touch zoom: a tap on the inline image hands its media path to the host
    // the App root provides, which draws the pinch-zoom viewer over everything.
    val zoom = if (zoomable) LocalMediaZoom.current else null
    val bmp = bitmap
    val tap = if (zoom != null && bmp != null) Modifier.pressable(haptic = false) { zoom.open(path, bmp) } else Modifier
    when {
        bmp != null -> Image(
            bmp,
            contentDescription = shortenPath(path).second,
            contentScale = ContentScale.Fit,
            modifier = modifier.then(tap).clip(RoundedCornerShape(10.dp)),
        )
        failure != null -> Box(
            modifier
                .heightIn(min = 72.dp)
                .fillMaxWidth()
                .background(Palette.Raised, RoundedCornerShape(12.dp)),
            contentAlignment = androidx.compose.ui.Alignment.Center,
        ) {
            ArtifactFailure(failure!!, retryLabel = tr("Retry"), onRetry = { retry++ })
        }
        else -> Box(
            modifier
                .height(120.dp)
                .fillMaxWidth()
                .shimmer()
                .background(Palette.Raised, RoundedCornerShape(12.dp)),
        )
    }
}

/** A tap's zoom request: the media path, and the row's own decode to show while the sharp one loads. */
class MediaZoomRequest(val path: String, val preview: ImageBitmap?)

/** Holds the media a tap asked to zoom ([LocalMediaZoom] provides it at the App root). */
class MediaZoomHost {
    var pending by mutableStateOf<MediaZoomRequest?>(null)
        private set

    fun open(path: String, preview: ImageBitmap? = null) { pending = MediaZoomRequest(path, preview) }

    fun close() { pending = null }
}

val LocalMediaZoom = compositionLocalOf { MediaZoomHost() }

/**
 * Where the zoom viewer is drawn. Phones and desktop give it its own
 * full-screen Dialog window; the Android Auto host cannot create dialog
 * windows at all (window type 2030 vs LayoutParams 2 — see [TillerSheet]), so
 * there it is an opaque layer inside the one car window, closed by Back
 * through Helm's BackHandler like the car's other full pages.
 */
@Composable
internal fun MediaZoomFrame(onClose: () -> Unit, content: @Composable () -> Unit) {
    if (LocalSheetHost.current == SheetHost.Car) {
        Box(Modifier.fillMaxSize()) { content() }
        return
    }
    Dialog(
        onDismissRequest = onClose,
        // `decorFitsSystemWindows` is android-only; the desktop Dialog is
        // already window-sized and the phone viewer keeps its insets padding.
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) { content() }
}

/**
 * Full-screen pinch-zoom viewer for inline media. Pinch scales (6x cap),
 * one finger pans while zoomed, double-tap flips between fit and 2x. The
 * row's own decode ([preview], else the row cache) shows at once; when it
 * reached its decode bound the original is larger, so the viewer fetches the
 * file again and swaps in a decode up to [ZOOM_DECODE_MAX] — zooming into a
 * 1024 px row decode only magnifies blur.
 */
@Composable
fun MediaZoomViewer(client: HelmClient, path: String, preview: ImageBitmap? = null, onClose: () -> Unit) {
    MediaZoomFrame(onClose) {
        val cacheKey = client.mediaCacheKey(path)
        var bitmap by remember(client, path) { mutableStateOf(preview ?: MediaCache.get(cacheKey)) }
        var failure by remember(client, path) { mutableStateOf<String?>(null) }
        LaunchedEffect(client, path) {
            val shown = bitmap
            if (shown != null && maxOf(shown.width, shown.height) < ROW_DECODE_MAX) return@LaunchedEffect
            val result = client.fetchMediaResult(path, MAX_ATTACHMENT_BYTES.toLong())
            val bytes = (result as? MediaFetchResult.Loaded)?.bytes
            val decoded = bytes?.let { decodeAttachmentBitmap(it, maxDimension = ZOOM_DECODE_MAX) }
            when {
                decoded != null -> bitmap = decoded
                shown == null -> failure = (result as? MediaFetchResult.Unavailable)?.message ?: tr("This image could not be opened.")
            }
        }
        val scale = remember { mutableFloatStateOf(1f) }
        val offset = remember { mutableStateOf(Offset.Zero) }
        val transformState = rememberTransformableState { zoomChange, panChange, _ ->
            scale.floatValue = (scale.floatValue * zoomChange).coerceIn(1f, 6f)
            offset.value = if (scale.floatValue > 1f) offset.value + panChange else Offset.Zero
        }
        Box(
            Modifier.fillMaxSize().background(Color(0xFF000000))
                .pointerInput(Unit) {
                    // Tap closes, double-tap flips fit/2x. The image itself takes
                    // the transformable modifier, so pinch/pan never read as taps.
                    detectTapGestures(
                        onTap = { onClose() },
                        onDoubleTap = {
                            if (scale.floatValue > 1.01f) {
                                scale.floatValue = 1f; offset.value = Offset.Zero
                            } else scale.floatValue = 2f
                        },
                    )
                },
            contentAlignment = Alignment.Center,
        ) {
            val bmp = bitmap
            when {
                bmp != null -> Image(
                    bmp,
                    contentDescription = shortenPath(path).second,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxSize()
                        .graphicsLayer {
                            scaleX = scale.floatValue
                            scaleY = scale.floatValue
                            translationX = offset.value.x
                            translationY = offset.value.y
                        }
                        .transformable(transformState),
                )
                failure != null -> Text(
                    failure!!,
                    color = Palette.TextFaint,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(24.dp),
                )
                else -> RunSpinner(size = 14.dp, color = Palette.Mauve, strokeWidth = 2.dp)
            }
            Box(
                Modifier.align(Alignment.TopEnd).systemBarsPadding().padding(10.dp)
                    .size(40.dp).background(Color.Black.copy(alpha = 0.55f), RoundedCornerShape(20.dp))
                    .pressable(haptic = false) { onClose() },
                contentAlignment = Alignment.Center,
            ) { StrokeIcon(Glyph.Close, Color.White, 15.dp) }
        }
    }
}

// ------------------------------------------------------------------- diff

private const val DIFF_CAP = 240

/**
 * `forceKind` covers add/delete changes, whose `diff` is the raw file body
 * with no +/- prefixes — every line is one kind.
 */
@Composable
fun DiffView(text: String, forceKind: String?, cascadeKey: Any? = text) {
    var all by rememberSaveable(text.hashCode()) { mutableStateOf(false) }
    val lines = remember(text) { text.trimEnd('\n').split('\n') }
    val shown = if (all) lines else lines.take(DIFF_CAP)

    // One shared progress drives the whole cascade — cheap at any line count.
    //
    // Keyed on [cascadeKey], not on the text. Keyed on the text, a diff that
    // arrives in pieces would tear down the Animatable and replay the entire
    // 440ms cascade on every chunk — the file would keep re-fading in as it
    // streamed. Call sites that have a stable identity for the change pass it;
    // the default keeps the old behaviour for one-shot text.
    val cascade = remember(cascadeKey) { Animatable(0f) }
    LaunchedEffect(cascadeKey) {
        if (Motion.reduced) cascade.snapTo(1f)
        else cascade.animateTo(1f, androidx.compose.animation.core.tween(440))
    }

    Column {
        shown.forEachIndexed { i, line ->
            val kind = forceKind ?: when {
                line.startsWith("@@") -> "meta"
                line.startsWith("+") && !line.startsWith("+++") -> "add"
                line.startsWith("-") && !line.startsWith("---") -> "del"
                else -> "ctx"
            }
            val sign = when (kind) { "add" -> "+"; "del" -> "−"; else -> " " }
            val body = if (forceKind == null && (kind == "add" || kind == "del")) line.drop(1) else line
            val bg = when (kind) {
                "add" -> Palette.AddWash
                "del" -> Palette.DelWash
                else -> Color.Transparent
            }
            val delay = minOf(i * 12, 280)
            Row(
                Modifier
                    .fillMaxWidth()
                    .graphicsLayer {
                        val p = ((cascade.value * 440f - delay) / 160f).coerceIn(0f, 1f)
                        alpha = p
                        translationX = (1f - p) * -6.dp.toPx()
                    }
                    .background(bg),
            ) {
                Text(
                    sign,
                    color = when (kind) {
                        "add" -> Palette.Ok
                        "del" -> Palette.Bad
                        else -> Palette.Hint
                    },
                    fontFamily = Fonts.mono(),
                    fontSize = 11.5.sp,
                    lineHeight = 18.sp,
                    modifier = Modifier.width(18.dp),
                    textAlign = TextAlign.Center,
                )
                Text(
                    body.ifEmpty { " " },
                    color = when (kind) {
                        "add", "del" -> Palette.Text
                        "meta" -> Palette.TextGhost
                        else -> Palette.TextDim
                    },
                    fontFamily = Fonts.mono(),
                    fontSize = 11.5.sp,
                    lineHeight = 18.sp,
                    modifier = Modifier.weight(1f),
                )
            }
        }
        if (!all && lines.size > DIFF_CAP) {
            Text(
                "⋯ show all ${lines.size} lines",
                color = Palette.TextGhost,
                fontFamily = Fonts.sans(),
                fontSize = 11.5.sp,
                modifier = Modifier
                    .heightIn(min = 44.dp)
                    .pressable { all = true }
                    .padding(vertical = 6.dp),
            )
        }
    }
}
