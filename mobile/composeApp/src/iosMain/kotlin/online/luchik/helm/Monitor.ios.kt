package online.luchik.helm

import platform.Foundation.NSRecursiveLock

/** The same reentrant semantics `synchronized` gives on the JVM. */
internal actual class Monitor actual constructor() {
    private val lock = NSRecursiveLock()

    actual fun <T> with(block: () -> T): T {
        lock.lock()
        try {
            return block()
        } finally {
            lock.unlock()
        }
    }
}
