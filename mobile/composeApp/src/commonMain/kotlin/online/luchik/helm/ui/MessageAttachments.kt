package online.luchik.helm.ui

import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import online.luchik.helm.MAX_ATTACHMENT_COUNT
import online.luchik.helm.state.str

internal val LocalArtifactThreadId = staticCompositionLocalOf<String?> { null }

internal data class MessageAttachment(val path: String, val name: String?, val structured: Boolean)

private val ATTACHED_FILE = Regex("^Attached file: \\[([^\\]\\r\\n]*)\\]\\(([^\\r\\n]+)\\)\\r?$", RegexOption.MULTILINE)

internal fun messageAttachments(raw: JsonObject?, text: String): List<MessageAttachment> {
    val found = LinkedHashMap<String, MessageAttachment>()
    fun add(path: String?, name: String?, structured: Boolean) {
        val normalized = normalizeArtifactPath(path) ?: return
        if (found.size >= MAX_ATTACHMENT_COUNT) return
        val attachment = MessageAttachment(normalized, name?.trim()?.takeIf(String::isNotEmpty)?.take(240), structured)
        if (found[normalized]?.structured != true) found[normalized] = attachment
    }
    fun references(value: String) {
        ATTACHED_FILE.findAll(value).forEach { add(it.groupValues[2], it.groupValues[1], false) }
    }
    (raw?.get("content") as? JsonArray)?.forEach { value ->
        val part = value as? JsonObject ?: return@forEach
        when (part.str("type")) {
            "localImage" -> add(part.str("path"), part.str("name"), true)
            // A Hermes attachment by the gateway's public URL is a workspace file the helm serves
            // (normalizeArtifactPath maps it to its /hermes-media ref); any other URL stays out.
            "image" -> part.str("url")?.let(::normalizeArtifactPath)?.let { add(it, part.str("name"), true) }
            "text" -> references(part.str("text") ?: "")
        }
    }
    references(text)
    return found.values.toList()
}

internal fun artifactMediaPath(path: String, threadId: String?): String {
    val laptop = threadId?.startsWith("claude-laptop-") == true || threadId?.startsWith("terminal-laptop-") == true
    return if (laptop && path.startsWith('/') && !path.startsWith("//") &&
        !path.startsWith("/__tiller_laptop__/") && !path.startsWith("/hermes-media/")) {
        "/__tiller_laptop__$path"
    } else path
}
