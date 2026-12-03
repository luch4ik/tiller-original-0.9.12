package online.luchik.helm.digest

import java.util.TimeZone

// The desktop target is a dev harness — no recordings, no SMS, no scheduler.
actual object DigestScheduler {
    actual fun apply(enabled: Boolean, hour: Int, minute: Int) {}
    actual fun runNow() {}
    actual fun hasSmsAccess(): Boolean = false
    actual fun requestSmsAccess(onResult: (Boolean) -> Unit) = onResult(false)
}

internal actual fun localZoneOffsetMinutes(atMs: Long): Int = TimeZone.getDefault().getOffset(atMs) / 60_000
internal actual fun localZoneId(): String = TimeZone.getDefault().id
