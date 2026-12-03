package online.luchik.helm.state

fun formatWorkedTime(elapsedMs: Long): String {
    val seconds = elapsedMs.coerceAtLeast(0) / 1000
    if (seconds < 60) return "$seconds s"
    val minutes = seconds / 60
    return if (seconds % 60 == 0L) "$minutes min" else "$minutes min ${seconds % 60} s"
}

fun turnElapsedMs(elapsedMs: Long?, startedAt: Long?, now: Long = nowMs()): Long? =
    elapsedMs?.takeIf { it >= 0 } ?: startedAt?.let { (now - it).coerceAtLeast(0) }
