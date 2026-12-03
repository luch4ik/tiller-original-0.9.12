package online.luchik.helm.digest

import platform.Foundation.NSDate
import platform.Foundation.NSTimeZone
import platform.Foundation.dateWithTimeIntervalSince1970
import platform.Foundation.localTimeZone

// iPhone keeps call recordings in Notes/Files and exposes no SMS store — the
// digest is an Android feature; these keep the shared UI compiling.
actual object DigestScheduler {
    actual fun apply(enabled: Boolean, hour: Int, minute: Int) {}
    actual fun runNow() {}
    actual fun hasSmsAccess(): Boolean = false
    actual fun requestSmsAccess(onResult: (Boolean) -> Unit) = onResult(false)
}

internal actual fun localZoneOffsetMinutes(atMs: Long): Int =
    (NSTimeZone.localTimeZone.secondsFromGMTForDate(NSDate.dateWithTimeIntervalSince1970(atMs / 1000.0)) / 60).toInt()

internal actual fun localZoneId(): String = NSTimeZone.localTimeZone.name
