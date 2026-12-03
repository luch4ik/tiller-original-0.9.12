package online.luchik.helm.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import org.jetbrains.compose.resources.decodeToImageBitmap
import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi

private const val MAX_TOOL_IMAGE_CHARS = 6 * 1024 * 1024
private val embeddedData = Regex("""data:[^\s"'<>]*?;base64,[A-Za-z0-9+/=_-]*""", RegexOption.IGNORE_CASE)
private val multimodalFlag = Regex(""""_multimodal"\s*:\s*true""")

/** Display-only: never change the original tool result or the model's pixels. */
internal fun hideEmbeddedData(text: String): String = embeddedData.replace(text, "[embedded media omitted]")

/** Streaming gateway previews can end mid-base64 and therefore are not valid JSON. */
internal fun truncatedVisionSummary(value: JsonElement): String? {
    val text = (value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    if (!text.trimStart().startsWith("{")) return null
    if (!text.contains("[Gateway truncated this result]")) return null
    if (!multimodalFlag.containsMatchIn(text)) return null
    if (!text.contains("data:image/") || !text.contains("image_url")) return null
    return "Image supplied to the model\nGateway details truncated; original image remains in your message."
}

internal fun toolImages(value: JsonElement?): List<String> {
    val images = linkedSetOf<String>()
    fun visit(value: JsonElement?, depth: Int) {
        if (depth > 12 || images.size >= 3) return
        when (value) {
            is JsonPrimitive -> if (value.isString) {
                val text = value.content.trim()
                if (text.startsWith("{") || text.startsWith("["))
                    runCatching { Json.parseToJsonElement(text) }.getOrNull()?.let { visit(it, depth + 1) }
            }
            is JsonArray -> value.forEach { visit(it, depth + 1) }
            is JsonObject -> {
                val type = (value["type"] as? JsonPrimitive)?.content
                val url = when (type) {
                    "image_url" -> ((value["image_url"] as? JsonObject)?.get("url") as? JsonPrimitive)?.contentOrNull
                    "image" -> {
                        val mime = (value["mimeType"] as? JsonPrimitive)?.content
                        val data = (value["data"] as? JsonPrimitive)?.content
                        if (mime != null && data != null) "data:$mime;base64,$data" else null
                    }
                    else -> null
                }
                if (url != null && url.length <= MAX_TOOL_IMAGE_CHARS &&
                    listOf("data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,").any(url::startsWith)) images += url
                value.values.forEach { visit(it, depth + 1) }
            }
            else -> Unit
        }
    }
    visit(value, 0)
    return images.toList()
}

@OptIn(ExperimentalEncodingApi::class)
@Composable
internal fun ToolImagePreview(data: String, modifier: Modifier = Modifier) {
    var bitmap by remember(data) { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember(data) { mutableStateOf(false) }
    LaunchedEffect(data) {
        bitmap = withContext(Dispatchers.Default) {
            runCatching { Base64.decode(data.substringAfter(',' )).decodeToImageBitmap() }.getOrNull()
        }
        failed = bitmap == null
    }
    val image = bitmap
    if (image != null) Image(image, contentDescription = tr("Image supplied to the model"),
        contentScale = ContentScale.Fit, modifier = modifier.heightIn(max = 200.dp))
    else Text(tr(if (failed) "Image preview unavailable" else "Loading image…"),
        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = modifier)
}
