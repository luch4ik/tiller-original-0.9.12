package online.luchik.helm

/**
 * A reentrant monitor common code can name. `synchronized` is a JVM builtin, so a
 * shared file cannot use it — and a store that guards a queue from both the UI
 * thread and a background coroutine needs one on every target, not just Android.
 *
 * Reentrancy matters: `synchronized` is reentrant on the JVM, and a critical
 * section here can be entered again from within its own block.
 */
internal expect class Monitor() {
    fun <T> with(block: () -> T): T
}
