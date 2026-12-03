package online.luchik.helm.ui

import platform.Foundation.NSRecursiveLock

private val bitmapCacheLock = NSRecursiveLock()

internal actual fun <T> withBitmapCacheLock(block: () -> T): T {
    bitmapCacheLock.lock()
    return try {
        block()
    } finally {
        bitmapCacheLock.unlock()
    }
}
