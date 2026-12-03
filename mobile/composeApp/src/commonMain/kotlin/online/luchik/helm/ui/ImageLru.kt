package online.luchik.helm.ui

import androidx.compose.ui.graphics.ImageBitmap

internal expect fun <T> withBitmapCacheLock(block: () -> T): T

/**
 * Decoded bitmaps shared by the transcript's media and inline-artifact caches,
 * bounded by bytes rather than entries: twenty 12-megapixel photos at 4 B/px
 * were 960 MB under the old 20-entry caps. Least recently used goes first.
 */
internal object BitmapBudget {
    const val BYTES = 48L * 1024 * 1024

    private val map = LinkedHashMap<String, ImageBitmap>()
    private var used = 0L

    private fun cost(bitmap: ImageBitmap): Long = bitmap.width.toLong() * bitmap.height * 4

    fun get(key: String): ImageBitmap? = withBitmapCacheLock {
        val hit = map.remove(key) ?: return@withBitmapCacheLock null
        map[key] = hit // touched → most recent
        hit
    }

    fun put(key: String, bitmap: ImageBitmap): Unit = withBitmapCacheLock {
        map.remove(key)?.let { used -= cost(it) }
        if (cost(bitmap) > BYTES) return@withBitmapCacheLock
        map[key] = bitmap
        used += cost(bitmap)
        val eldest = map.entries.iterator()
        while (used > BYTES && map.size > 1 && eldest.hasNext()) {
            val entry = eldest.next()
            if (entry.key == key) continue
            eldest.remove()
            used -= cost(entry.value)
        }
    }
}
