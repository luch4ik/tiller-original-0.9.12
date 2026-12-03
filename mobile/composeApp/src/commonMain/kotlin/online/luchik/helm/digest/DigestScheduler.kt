package online.luchik.helm.digest

/**
 * The phone side of the daily digest: a background job that re-listens to the
 * day's call recordings (and, opted in, SMS) and hands them to the helm. Only
 * Android has the recordings, the SMS store and WorkManager; the other targets
 * are inert so shared UI can call this unconditionally.
 */
expect object DigestScheduler {
    /** Enable = (re)schedule the daily run at local `hour:minute`; disable = cancel it. */
    fun apply(enabled: Boolean, hour: Int, minute: Int)

    /** Queue one run right away, independent of the schedule. */
    fun runNow()

    /** Whether the SMS store can be read now. */
    fun hasSmsAccess(): Boolean

    /**
     * Ask for SMS (and contact-name) access. `onResult(true)` once SMS can be
     * read; contacts are optional and only enrich the rows with names.
     */
    fun requestSmsAccess(onResult: (Boolean) -> Unit)
}

/** Local zone offset from UTC, in minutes, at the given instant. */
internal expect fun localZoneOffsetMinutes(atMs: Long): Int

/** IANA zone id such as "Asia/Jerusalem" — reported to the helm as `tz`. */
internal expect fun localZoneId(): String
