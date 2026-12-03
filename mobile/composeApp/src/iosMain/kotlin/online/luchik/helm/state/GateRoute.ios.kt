package online.luchik.helm.state

import platform.Foundation.NSDate
import platform.Foundation.NSTimeZone
import platform.Foundation.dateWithTimeIntervalSince1970
import platform.Foundation.localTimeZone
import platform.Foundation.timeZoneWithName

internal actual fun zoneOffsetMinutes(zoneId: String, atMs: Long): Int {
    val zone = NSTimeZone.timeZoneWithName(zoneId) ?: NSTimeZone.localTimeZone
    return (zone.secondsFromGMTForDate(NSDate.dateWithTimeIntervalSince1970(atMs / 1000.0)) / 60).toInt()
}
