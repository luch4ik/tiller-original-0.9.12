package online.luchik.helm.digest

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.abs

/**
 * Pure daily-digest logic: the day window, the schedule arithmetic and the
 * upload payload. No clocks, no platform — the Android worker only supplies
 * rows, so all of this is exercised from desktopTest.
 *
 * Civil-date maths is done by hand (days-from-civil, Hinnant) because the app
 * carries no datetime library and a zone offset in minutes is all it needs.
 */

internal const val DAY_MS = 86_400_000L

/** Days since 1970-01-01 → proleptic Gregorian (year, month, day). */
internal fun civilFromDays(days: Long): Triple<Int, Int, Int> {
    val z = days + 719_468
    val era = (if (z >= 0) z else z - 146_096) / 146_097
    val doe = z - era * 146_097
    val yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365
    val doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
    val mp = (5 * doy + 2) / 153
    val day = doy - (153 * mp + 2) / 5 + 1
    val month = if (mp < 10) mp + 3 else mp - 9
    val year = yoe + era * 400 + (if (month <= 2) 1 else 0)
    return Triple(year.toInt(), month.toInt(), day.toInt())
}

/** (year, month, day) → days since 1970-01-01. */
internal fun daysFromCivil(year: Int, month: Int, day: Int): Long {
    val y = (if (month <= 2) year - 1 else year).toLong()
    val era = (if (y >= 0) y else y - 399) / 400
    val yoe = y - era * 400
    val doy = (153 * (if (month > 2) month - 3 else month + 9) + 2) / 5 + day - 1
    val doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
    return era * 146_097 + doe - 719_468
}

private fun pad2(n: Int): String = if (n < 10) "0$n" else n.toString()

internal fun localDayIndex(epochMs: Long, zoneOffsetMinutes: Int): Long =
    (epochMs + zoneOffsetMinutes * 60_000L).floorDiv(DAY_MS)

/** UTC instant of local midnight on the local day containing `epochMs`. */
fun localMidnightMs(epochMs: Long, zoneOffsetMinutes: Int): Long =
    localDayIndex(epochMs, zoneOffsetMinutes) * DAY_MS - zoneOffsetMinutes * 60_000L

/** "YYYY-MM-DD" of the local day containing `epochMs`. */
fun localDayString(epochMs: Long, zoneOffsetMinutes: Int): String {
    val (y, m, d) = civilFromDays(localDayIndex(epochMs, zoneOffsetMinutes))
    return "$y-${pad2(m)}-${pad2(d)}"
}

/** "HH:MM" local wall clock of `epochMs`. */
fun localClock(epochMs: Long, zoneOffsetMinutes: Int): String {
    val minuteOfDay = ((epochMs + zoneOffsetMinutes * 60_000L).mod(DAY_MS) / 60_000L).toInt()
    return "${pad2(minuteOfDay / 60)}:${pad2(minuteOfDay % 60)}"
}

fun clockLabel(hour: Int, minute: Int): String = "${pad2(hour)}:${pad2(minute)}"

/** What one run covers: the local `day` it reports and the instant it scans from. */
data class DigestWindow(val day: String, val fromMs: Long)

/**
 * Scan from the later of local midnight and the last successful digest, so a
 * second run on the same day only adds what arrived since; a run on a new day
 * starts at midnight regardless of when yesterday's digest went out.
 */
fun digestWindow(nowMs: Long, lastDigestAt: Long?, zoneOffsetMinutes: Int): DigestWindow {
    val midnight = localMidnightMs(nowMs, zoneOffsetMinutes)
    val last = (lastDigestAt ?: 0L).coerceAtMost(nowMs)
    return DigestWindow(localDayString(nowMs, zoneOffsetMinutes), maxOf(midnight, last))
}

/** Milliseconds until the next local `hour:minute`; today if still ahead, else tomorrow. */
fun nextOccurrenceDelayMs(nowMs: Long, hour: Int, minute: Int, zoneOffsetMinutes: Int): Long {
    var target = localMidnightMs(nowMs, zoneOffsetMinutes) + hour * 3_600_000L + minute * 60_000L
    if (target <= nowMs) target += DAY_MS
    return target - nowMs
}

/** Telephony.Sms.TYPE → wire direction; drafts, outbox, failed and queued are dropped. */
fun smsDirection(type: Int): String? = when (type) {
    1 -> "in"
    2 -> "out"
    else -> null
}

private val recordingStamp = Regex("_(\\d{6})_(\\d{6})(?=\\D|$)")

/**
 * Samsung names a recording after the call's start: `…_YYMMDD_HHMMSS.m4a`.
 * Read that when it is there and plausible; otherwise back off from the
 * MediaStore add time (roughly the call's end) by the duration.
 */
fun recordingStartSeconds(name: String, addedAtSeconds: Long, durationMs: Long, zoneOffsetMinutes: Int): Long {
    val fallback = (addedAtSeconds - durationMs / 1000).coerceAtLeast(0L)
    val stamp = recordingStamp.findAll(name).lastOrNull() ?: return fallback
    val d = stamp.groupValues[1]
    val t = stamp.groupValues[2]
    val year = 2000 + d.substring(0, 2).toInt()
    val month = d.substring(2, 4).toInt()
    val day = d.substring(4, 6).toInt()
    val hour = t.substring(0, 2).toInt()
    val minute = t.substring(2, 4).toInt()
    val second = t.substring(4, 6).toInt()
    if (month !in 1..12 || day !in 1..31 || hour > 23 || minute > 59 || second > 59) return fallback
    val localMs = daysFromCivil(year, month, day) * DAY_MS + (hour * 3600L + minute * 60L + second) * 1000L
    val parsed = (localMs - zoneOffsetMinutes * 60_000L) / 1000
    // A stamp days away from the file's own add time is not this call's.
    if (addedAtSeconds > 0 && abs(parsed - addedAtSeconds) > 2 * DAY_MS / 1000) return fallback
    return parsed
}

class DigestCall(
    val callId: String,
    val contact: String,
    val file: String,
    val startedAt: Long,   // epoch seconds
    val durationMs: Long,
    val transcript: String,
)

class DigestSms(
    val at: Long,          // epoch millis
    val direction: String, // "in" | "out"
    val address: String,
    val name: String?,
    val body: String,
)

/** The `POST /api/studio/daily-digest` body, with the helm's caps applied here. */
object DigestPayload {
    const val MAX_CALLS = 60
    const val MAX_SMS = 500
    const val MAX_TRANSCRIPT = 60_000

    fun build(day: String, tz: String, calls: List<DigestCall>, sms: List<DigestSms>, note: String? = null): JsonObject =
        buildJsonObject {
            put("day", day)
            put("tz", tz)
            put("calls", buildJsonArray {
                // Chronological, and when over the cap the newest survive.
                for (c in calls.sortedBy { it.startedAt }.takeLast(MAX_CALLS)) {
                    add(buildJsonObject {
                        put("callId", c.callId)
                        put("contact", c.contact)
                        put("file", c.file)
                        put("startedAt", c.startedAt)
                        put("durationMs", c.durationMs)
                        put("transcript", c.transcript.take(MAX_TRANSCRIPT))
                    })
                }
            })
            put("sms", buildJsonArray {
                for (s in sms.sortedBy { it.at }.takeLast(MAX_SMS)) {
                    add(buildJsonObject {
                        put("at", s.at)
                        put("direction", s.direction)
                        put("address", s.address)
                        if (!s.name.isNullOrBlank()) put("name", s.name)
                        put("body", s.body)
                    })
                }
            })
            if (!note.isNullOrBlank()) put("note", note)
        }
}

/** How many times one pending payload is re-offered before the worker gives up on it. */
const val MAX_DIGEST_RESUBMITS = 3

/** What the worker does with a pending digest once it has asked the helm about its receipt. */
enum class PendingDigestAction {
    /** The helm finished: clear the checkpoint, record the digest, done. */
    Completed,
    /** The helm is still analysing: check again later. */
    AwaitAnalysis,
    /** The helm gave up on this payload (`status: failed`): terminal, drop the pending file. */
    Failed,
    /** The helm never reported this id back after [MAX_DIGEST_RESUBMITS] resubmits: terminal too. */
    GiveUp,
    /** No receipt yet (never acknowledged, lost ack, server restart): offer the payload again. */
    Resubmit,
}

/**
 * The pending-receipt decision, kept pure so the desktop suite can pin it. Before this a `failed`
 * receipt fell into the resubmit branch: the helm deduped the payload back to the same failed row,
 * the worker answered `retry()`, and the pending file never cleared — so no new digest was ever
 * collected (AUDIT-2026-09-20 finding 13).
 *
 * @param status the receipt's `status` on the helm, or null when the id was not found (or was never issued).
 * @param hasId whether the pending file carries an id the helm acknowledged.
 * @param resubmits how many times this payload has already been re-offered.
 */
fun pendingDigestAction(status: String?, hasId: Boolean, resubmits: Int, maxResubmits: Int = MAX_DIGEST_RESUBMITS): PendingDigestAction =
    when {
        status == "completed" -> PendingDigestAction.Completed
        status == "running" -> PendingDigestAction.AwaitAnalysis
        status == "failed" -> PendingDigestAction.Failed
        hasId && resubmits >= maxResubmits -> PendingDigestAction.GiveUp
        else -> PendingDigestAction.Resubmit
    }

/** "Last digest: today 21:31 · 3 calls, 12 SMS" — `label` translates the fixed words. */
fun digestStatusLine(
    nowMs: Long,
    lastDigestAt: Long?,
    status: String?,
    zoneOffsetMinutes: Int,
    label: (String) -> String = { it },
): String {
    val at = lastDigestAt?.takeIf { it > 0 }
    val whenText = if (at == null) label("never") else {
        val clock = localClock(at, zoneOffsetMinutes)
        when (localDayIndex(at, zoneOffsetMinutes) - localDayIndex(nowMs, zoneOffsetMinutes)) {
            0L -> "${label("today")} $clock"
            -1L -> "${label("yesterday")} $clock"
            else -> "${localDayString(at, zoneOffsetMinutes)} $clock"
        }
    }
    val s = status?.trim().orEmpty()
    return label("Last digest") + ": " + whenText + if (s.isEmpty()) "" else " · " + label(s)
}
