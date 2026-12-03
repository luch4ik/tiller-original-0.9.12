package online.luchik.helm.state

import java.util.TimeZone

internal actual fun zoneOffsetMinutes(zoneId: String, atMs: Long): Int =
    TimeZone.getTimeZone(zoneId).getOffset(atMs) / 60_000
