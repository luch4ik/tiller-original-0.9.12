package online.luchik.helm.state

fun subduedSession(updatedAt: Long, now: Long, current: Boolean = false): Boolean =
    !current && (updatedAt <= 0L || now / 1000 - updatedAt > 15 * 60)
