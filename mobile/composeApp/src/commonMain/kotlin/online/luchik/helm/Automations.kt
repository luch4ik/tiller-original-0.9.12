package online.luchik.helm

import kotlinx.serialization.json.*

/** Device collection is a separate explicit opt-in, independent of personal-context sampling. */
expect object AutomationPlatform {
    fun deviceId(): String?
    fun enabled(): Boolean
    fun locationEnabled(): Boolean
    fun status(): String
    fun setEnabled(enabled: Boolean)
    fun setLocationEnabled(enabled: Boolean)
    fun refresh()
}

internal const val AUTOMATION_EVENT_MAX_AGE_MS = 5 * 60_000L

/** Old transitions must never replay as new actions after a long offline period. */
internal fun freshAutomationEvents(events: List<JsonObject>, now: Long, locationEnabled: Boolean): List<JsonObject> =
    events.filter {
        val at = it["at"]?.jsonPrimitive?.longOrNull ?: return@filter false
        val type = it["type"]?.jsonPrimitive?.contentOrNull
        now - at in 0..AUTOMATION_EVENT_MAX_AGE_MS && (type == "bluetooth" || (type == "location" && locationEnabled))
    }.takeLast(200)

/**
 * Location sampling while a rule needs it: one balanced-power request (no GPS lock) every five
 * minutes. It used to be every enabled provider at 60 s / 0 m, GPS included, around the clock and
 * with no rule needing it (owner audit 2026-10-24). The helm treats a fix older than ten minutes as
 * unknown, so a fix is sent at least every [AUTOMATION_FIX_KEEPALIVE_MS] even when standing still,
 * and sooner only after a move of [AUTOMATION_FIX_MOVE_METERS].
 */
internal const val AUTOMATION_FIX_INTERVAL_MS = 5 * 60_000L
internal const val AUTOMATION_FIX_MIN_INTERVAL_MS = 2 * 60_000L
internal const val AUTOMATION_FIX_KEEPALIVE_MS = 4 * 60_000L + 30_000L
internal const val AUTOMATION_FIX_MOVE_METERS = 100f

/** Whether a new fix is worth an upload: the first, a real move, or the keepalive for the helm's freshness window. */
internal fun automationFixDue(lastSentAt: Long?, movedMeters: Float?, at: Long): Boolean =
    lastSentAt == null || at - lastSentAt >= AUTOMATION_FIX_KEEPALIVE_MS ||
        (movedMeters != null && movedMeters >= AUTOMATION_FIX_MOVE_METERS)

/** The helm's answer to a registration or an upload: does any enabled rule of this phone read location? Absent (an older helm) is no. */
internal fun automationNeedsLocation(answer: JsonObject?): Boolean =
    ((answer?.get("needs") as? JsonObject)?.get("location") as? JsonPrimitive)?.booleanOrNull == true
