package online.luchik.helm.ui

import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

private val attachmentDecoders = Semaphore(2)

internal expect fun boundedAttachmentBitmap(bytes: ByteArray, maxDimension: Int): ImageBitmap

internal suspend fun decodeAttachmentBitmap(bytes: ByteArray, maxDimension: Int = 2048): ImageBitmap? = attachmentDecoders.withPermit {
    withContext(Dispatchers.Default) {
        runCatching { boundedAttachmentBitmap(bytes, maxDimension) }.getOrNull()
    }
}
