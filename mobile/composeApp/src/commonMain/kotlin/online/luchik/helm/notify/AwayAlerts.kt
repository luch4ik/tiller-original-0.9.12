package online.luchik.helm.notify

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * The away listener's pure half: what a `tiller/notify` frame says, which Android channel it
 * belongs on, and what to raise after a reconnect. The Android service only draws what this
 * decides, so the decisions are covered by desktopTest.
 */

/** One alert as the helm sent it (`tiller/notify` params, or a row of `/api/notify/pending`). */
data class AwayAlert(
    val title: String,
    val body: String = "",
    /** The helm's identity for this alert: a newer alert with the same tag replaces the card. */
    val tag: String = "tiller-notify",
    val actions: List<String> = emptyList(),
    /** The conversation a tap opens. */
    val threadId: String? = null,
    /** `turn` for a turn card (helm 2026-10-24 and later); null for alerts that predate kinds. */
    val kind: String? = null,
    /** The turn finished in a watched laptop/terminal session, not in a conversation started from Tiller. */
    val session: Boolean = false,
) {
    val isTurn: Boolean get() = kind == "turn" || tag.startsWith("tiller-turn")

    /** Approvals and questions: the helm can say whether they still wait (`/api/notify/pending`). */
    val isPrompt: Boolean get() = tag.startsWith("tiller-approval") || tag.startsWith("tiller-clarify")
}

/** Where an alert is filed on Android. The channels are the owner's switches. */
enum class AwayChannel { Alerts, AgentTurns, SessionTurns }

fun awayChannelFor(alert: AwayAlert): AwayChannel = when {
    alert.isTurn && alert.session -> AwayChannel.SessionTurns
    alert.isTurn -> AwayChannel.AgentTurns
    else -> AwayChannel.Alerts
}

/**
 * A turn card is updated in place by its thread's next turn without sounding again while it is
 * still showing: one card per thread, not a buzz per turn (11 cards in 80 minutes, owner audit
 * 2026-10-24). Conversations too since 2026-11-05 — an agent working through background jobs
 * finished a turn per job ("less notifications about background stuff"). Once the owner opens or
 * dismisses the card, the next turn alerts again. Approvals, questions and alerts sound each time.
 */
fun alertsOnlyOnce(alert: AwayAlert): Boolean = alert.isTurn

/** What one frame of the away stream asks of the listener. */
sealed interface AwayFrame {
    data class Alert(val alert: AwayAlert) : AwayFrame
    /** The helm's rules changed what a phone must collect (`tiller/automations`). */
    data class Automations(val deviceId: String, val location: Boolean) : AwayFrame
}

private val awayJson = Json { ignoreUnknownKeys = true; isLenient = true }

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

private fun JsonObject.flag(key: String): Boolean = (this[key] as? JsonPrimitive)?.booleanOrNull == true

/** A `tiller/notify` payload; null when it has no title. */
fun parseAwayAlert(params: JsonObject): AwayAlert? {
    val title = params.text("title")?.takeIf { it.isNotBlank() } ?: return null
    return AwayAlert(
        title = title,
        body = params.text("body").orEmpty(),
        tag = params.text("tag")?.takeIf { it.isNotBlank() } ?: "tiller-notify",
        actions = (params["actions"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }.orEmpty(),
        threadId = params.text("threadId")?.takeIf { it.isNotBlank() },
        kind = params.text("kind"),
        session = params.flag("session"),
    )
}

/** One `data:` payload of the away stream (`{seq, method, params}`); null for anything it does not act on. */
fun parseAwayFrame(data: String): AwayFrame? {
    if (data.isBlank()) return null
    val event = runCatching { awayJson.parseToJsonElement(data).jsonObject }.getOrNull() ?: return null
    val params = event["params"] as? JsonObject ?: return null
    return when (event.text("method")) {
        "tiller/notify" -> parseAwayAlert(params)?.let { AwayFrame.Alert(it) }
        "tiller/automations" -> {
            val deviceId = params.text("deviceId") ?: return null
            val needs = params["needs"] as? JsonObject
            AwayFrame.Automations(deviceId, needs?.flag("location") == true)
        }
        else -> null
    }
}

/** `/api/notify/pending`: what waits for the owner now; [partial] when the laptop did not answer in time. */
data class PendingAlerts(val alerts: List<AwayAlert>, val partial: Boolean)

fun parsePendingAlerts(body: String): PendingAlerts? = runCatching {
    val root = awayJson.parseToJsonElement(body).jsonObject
    val rows = root["notifications"] as? JsonArray ?: return null
    PendingAlerts(rows.mapNotNull { (it as? JsonObject)?.let(::parseAwayAlert) }, root.flag("partial"))
}.getOrNull()

/**
 * Approval and question alerts this phone already raised, by tag, so re-reading what is pending
 * after a reconnect does not raise them again — even after the owner swiped one away. Bounded by
 * count and age; persisted by the Android service as [encode].
 */
class AlertLedger(entries: Map<String, Long> = emptyMap()) {
    private val shown = LinkedHashMap<String, Long>(entries)

    val size: Int get() = shown.size

    fun has(tag: String): Boolean = tag in shown

    fun record(tag: String, at: Long) {
        shown.remove(tag)
        shown[tag] = at
        trim()
    }

    fun prune(now: Long) {
        shown.entries.removeAll { now - it.value > TTL_MS }
        trim()
    }

    /** Forget prompts no longer waiting (from a complete pending list): only waiting ones can be raised twice. */
    fun retainOnly(waiting: Set<String>) {
        shown.keys.retainAll(waiting)
    }

    private fun trim() {
        while (shown.size > LIMIT) shown.remove(shown.keys.first())
    }

    fun encode(): String = buildJsonObject { for ((tag, at) in shown) put(tag, at) }.toString()

    companion object {
        const val TTL_MS: Long = 3L * 24 * 60 * 60 * 1000
        const val LIMIT = 300

        fun decode(raw: String?): AlertLedger {
            if (raw.isNullOrBlank()) return AlertLedger()
            val root = runCatching { awayJson.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return AlertLedger()
            return AlertLedger(root.entries.mapNotNull { (tag, at) -> (at as? JsonPrimitive)?.longOrNull?.let { tag to it } }.toMap())
        }
    }
}

/**
 * What to raise after a reconnect.
 *
 * [replayed] are the alerts the helm replayed for the gap, oldest first; [pending] is what
 * `/api/notify/pending` says still waits, or null when that read failed (or the helm predates it).
 * - A replayed approval or question that no longer waits was answered meanwhile: dropped. A
 *   partial list (the laptop did not answer) proves nothing, so then they all stay.
 * - A waiting prompt this phone never raised — its alert was lost to a resync or a dead process —
 *   is raised now; one it already raised ([raised]) is not, even if the owner swiped it away.
 * - One alert per tag (the newest), and at most [limit]: a long gap must not bury the phone.
 */
fun reconcileAlerts(
    replayed: List<AwayAlert>,
    pending: PendingAlerts?,
    raised: (AwayAlert) -> Boolean,
    limit: Int = 20,
): List<AwayAlert> {
    val verifiable = pending != null && !pending.partial
    val waiting = pending?.alerts.orEmpty().map { it.tag }.toSet()
    val kept = replayed.filter { !it.isPrompt || !verifiable || it.tag in waiting }
    val missed = pending?.alerts.orEmpty().filter { !raised(it) }
    val newest = LinkedHashMap<String, AwayAlert>()
    for (alert in kept + missed) {
        newest.remove(alert.tag)
        newest[alert.tag] = alert
    }
    return newest.values.toList().takeLast(limit)
}
