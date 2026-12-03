package online.luchik.helm

/** Unchanged JVM behaviour: the same intrinsic `synchronized` this replaced. */
internal actual class Monitor actual constructor() {
    private val monitor = Any()

    actual fun <T> with(block: () -> T): T = synchronized(monitor) { block() }
}
