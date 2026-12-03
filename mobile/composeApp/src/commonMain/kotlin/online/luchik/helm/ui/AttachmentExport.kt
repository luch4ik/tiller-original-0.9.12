package online.luchik.helm.ui

import androidx.compose.runtime.Composable

internal fun safeAttachmentName(value: String): String {
    val name = value.substringAfterLast('/').substringAfterLast('\\')
        .filter { it >= ' ' && it != '\u007f' && it !in '\u202a'..'\u202e' && it !in '\u2066'..'\u2069' }
        .trim().trimStart('.').ifBlank { "attachment" }
    if (name.length <= 160) return name
    val extension = name.substringAfterLast('.', "").takeIf { it.length in 1..16 && it.all(Char::isLetterOrDigit) }
    return if (extension == null) name.take(160) else name.take(159 - extension.length) + "." + extension
}

fun interface AttachmentExporter {
    suspend fun export(bytes: ByteArray, fileName: String): Boolean
}

@Composable
expect fun rememberAttachmentExporter(): AttachmentExporter
