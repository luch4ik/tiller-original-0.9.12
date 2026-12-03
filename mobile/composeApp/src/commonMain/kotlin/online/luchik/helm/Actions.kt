package online.luchik.helm

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

/**
 * Phone-side hooks for the helm's automatable actions (server actionRoutes.ts): launcher shortcuts
 * that Samsung Modes and Routines lists as app actions, the Tasker/MacroDroid key, Quick Settings
 * tiles. Only Android has them; elsewhere the settings panel just lists the catalog.
 */
expect object ActionPlatform {
    /** Shortcuts, tiles and the broadcast API exist on this platform. */
    val supported: Boolean
    /** Re-publish the catalog-driven launcher shortcuts after the catalog was read. */
    fun publish(actions: List<ActionInfo>)
    /** Ask the launcher for a one-tap home-screen icon running this action. */
    fun pin(action: ActionInfo): Boolean
    /** Keep (or clear, with null) the action key the Tasker broadcast must present. */
    fun saveKey(token: String?)
    fun hasKey(): Boolean
    /** Copy to the clipboard; `sensitive` hides the preview where the OS supports it. */
    fun copy(text: String, sensitive: Boolean)
    /** Offer a Quick Settings tile ("gate" or "lights"); false when the OS cannot ask. */
    fun addTile(kind: String): Boolean
    /** Ids published as extra Routines shortcuts beyond the fixed ones, and how many fit in total. */
    fun routineExtras(): List<String>
    fun routineRoom(): Int
    /** Add or remove one extra Routines shortcut; answers with one line for the settings notice. */
    fun toggleRoutineExtra(action: ActionInfo): String
    /** Renew the shortcuts' secret: every shortcut made before (pinned, Tasker picks) stops working. */
    fun resetShortcuts(): String
}

/** One row of `GET /api/actions`. */
data class ActionInfo(
    val id: String,
    val label: String,
    val kind: String,
    val group: String,
    val icon: String,
    val needsConfirm: Boolean,
    val available: Boolean,
    val reason: String?,
    val permitted: Boolean,
)

fun parseActions(body: JsonObject): List<ActionInfo> {
    val rows = (body["actions"] as? kotlinx.serialization.json.JsonArray) ?: return emptyList()
    return rows.mapNotNull { element ->
        val row = element as? JsonObject ?: return@mapNotNull null
        fun text(key: String) = row[key]?.jsonPrimitive?.contentOrNull
        fun flag(key: String) = row[key]?.jsonPrimitive?.booleanOrNull
        val id = text("id")?.takeIf { ACTION_ID.matches(it) } ?: return@mapNotNull null
        ActionInfo(id = id, label = text("label") ?: id, kind = text("kind") ?: "", group = text("group") ?: "Other",
            icon = text("icon") ?: "routine", needsConfirm = flag("needsConfirm") ?: true, available = flag("available") ?: false,
            reason = text("reason"), permitted = flag("permitted") ?: false)
    }
}

val ACTION_ID = Regex("^[a-z0-9][a-z0-9._-]{1,63}$")

/**
 * The sources a run may report when it did not come from a tap inside Tiller (server actions.ts
 * UNATTENDED_SOURCES). The helm applies the owner's near-home rule for unattended gate runs only to
 * these, so a shortcut, tile or broadcast must never report anything else: another app starting the
 * exported trampoline could otherwise claim an in-app tap ("app") and skip that rule.
 */
val UNATTENDED_SOURCES: Set<String> = setOf("shortcut", "routine", "tile", "broadcast", "tasker", "macrodroid", "automation")

/** [candidate] when it names an unattended source, else [fallback] (itself one of them). */
fun unattendedSource(candidate: String?, fallback: String): String {
    require(fallback in UNATTENDED_SOURCES) { "fallback must be an unattended source" }
    return candidate?.trim()?.lowercase()?.takeIf { it in UNATTENDED_SOURCES } ?: fallback
}

/**
 * The proof an action shortcut carries (`tiller-action://run/<id>?k=<proof>`): an HMAC of the action
 * id under this install's shortcut secret. Shortcuts leave the app — Samsung Routines keeps them,
 * Tasker and MacroDroid store their legacy picks in exportable configs, and any app can ask the
 * exported picker for one — and a shortcut runs as the owner's session. With one proof per action, a
 * "lights off" shortcut held by another app cannot become "open the gate". [mac] is HMAC-SHA256 under
 * the secret (injected so the rule is testable off-device).
 */
object ShortcutProof {
    private const val CONTEXT = "tiller-action-shortcut:"
    const val LENGTH = 32

    fun of(mac: (ByteArray) -> ByteArray, id: String): String =
        mac((CONTEXT + id).encodeToByteArray()).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }.take(LENGTH)

    /** Constant-time; false for an invalid id or a proof of the wrong shape. */
    fun matches(mac: (ByteArray) -> ByteArray, id: String?, presented: String?): Boolean {
        if (id == null || !ACTION_ID.matches(id) || presented == null || presented.length != LENGTH) return false
        val expected = of(mac, id)
        var diff = 0
        for (i in 0 until LENGTH) diff = diff or (expected[i].code xor presented[i].code)
        return diff == 0
    }
}

/**
 * The action shortcuts the Android app always publishes, in order (after the four assistant
 * surfaces). Samsung Modes and Routines offers an app's shortcuts as its actions, so these are what
 * a routine can pick; ids must stay stable because a routine keeps the shortcut it picked.
 */
val ROUTINE_SHORTCUTS: List<Pair<String, String>> = listOf(
    "gate.btzet" to "Open the main gate",
    "gate.shlomi" to "Open the Gate B 15 gate",
    "lights.all.off" to "Turn all lights off",
    "lights.outside.on" to "Outside lights on",
    "lights.outside.off" to "Outside lights off",
    "curtains.all.open" to "Open all curtains",
    "curtains.all.close" to "Close all curtains",
    "ac.off" to "Turn the AC off",
    "tv.off" to "Turn the TV off",
)

/**
 * What the legacy CREATE_SHORTCUT picker (Tasker "Shortcut", MacroDroid "Launch Shortcut") offers. Its
 * result goes to whichever app launched the picker — any app may — and runs as the owner's session,
 * with no hourly budget and no notification to the owner. Gates therefore stay out of it: Tasker and
 * MacroDroid open a gate with an action key granted that gate, which brings the key's near-home rule,
 * budget, audit and the owner's notification. Routines, pinned icons and the tiles keep their gates.
 */
fun legacyPickerChoices(actions: List<ActionInfo>): List<ActionInfo> = actions.filterNot { it.id.startsWith("gate.") }

const val TASKER_ACTION = "online.luchik.helm.action.RUN_ACTION"

/** What to type into Tasker's or MacroDroid's "Send Intent" for one action. */
fun taskerSnippet(packageName: String, id: String, needsConfirm: Boolean): String = buildString {
    appendLine("Send Intent (target: Broadcast Receiver)")
    appendLine("Action: $TASKER_ACTION")
    appendLine("Package: $packageName")
    appendLine("Extra: id:$id")
    appendLine("Extra: key:<your action key>")
    if (needsConfirm) appendLine("Extra: confirm:true")
}.trimEnd()

/** The same action over HTTPS, for Tasker's "HTTP Request" or any script. */
fun httpSnippet(baseUrl: String, id: String, needsConfirm: Boolean): String =
    "POST ${baseUrl.trimEnd('/')}/api/actions/$id/run\n" +
        "Authorization: Bearer <your action key>\n" +
        "Content-Type: application/json\n\n" +
        (if (needsConfirm) "{\"confirm\": true, \"source\": \"tasker\"}" else "{\"source\": \"tasker\"}")
