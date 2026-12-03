package online.luchik.helm.ui

private val bitmapCacheLock = Any()

internal actual fun <T> withBitmapCacheLock(block: () -> T): T =
    synchronized(bitmapCacheLock, block)
