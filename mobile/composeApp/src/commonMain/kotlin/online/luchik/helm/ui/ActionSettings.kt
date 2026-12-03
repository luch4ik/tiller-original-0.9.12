package online.luchik.helm.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import online.luchik.helm.ActionInfo
import online.luchik.helm.ActionPlatform
import online.luchik.helm.ROUTINE_SHORTCUTS
import online.luchik.helm.net.HelmClient
import online.luchik.helm.parseActions
import online.luchik.helm.taskerSnippet

/**
 * Settings › Actions: what Samsung Modes and Routines, Tasker and the Quick Settings tiles can run,
 * and the safety knobs for gates. Every rule lives on the helm; this only shows and edits them.
 */
@Composable
fun ActionSettings(client: HelmClient) {
    var expanded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var actions by remember { mutableStateOf<List<ActionInfo>>(emptyList()) }
    var settings by remember { mutableStateOf<JsonObject?>(null) }
    var keys by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var gatesForTasker by remember { mutableStateOf(false) }
    var showAll by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun guarded(failure: String, block: suspend () -> Unit) {
        if (busy) return
        scope.launch {
            busy = true
            try { block(); problem = null }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) { problem = error.message?.takeIf { it.isNotBlank() } ?: failure }
            finally { busy = false }
        }
    }
    fun load() = guarded("Couldn’t load actions. Tap Refresh to retry.") {
        actions = parseActions(client.actions())
        settings = client.actionSettings()
        keys = client.actionKeys()["keys"]?.jsonArray?.mapNotNull { it as? JsonObject }.orEmpty()
        ActionPlatform.publish(actions)
    }

    SettingRow(label = "Actions", value = if (actions.isEmpty()) null else "${actions.count { it.available }} ready", disclosure = true, onTap = {
        expanded = !expanded
        if (expanded) load()
    })
    if (!expanded) return
    Column {
        Text("Run home actions without opening Tiller. In Modes and Routines add an action › Apps › Tiller and pick one; Tasker and MacroDroid use the key below.",
            style = MaterialTheme.typography.bodySmall, color = Palette.TextDim)
        SheetRow(title = if (busy) "Working…" else "Refresh", sub = problem ?: notice) { notice = null; load() }

        // ---------------------------------------------------------- routines
        SettingsSectionLabel("In Modes and Routines")
        val fixed = ROUTINE_SHORTCUTS.map { it.first }.toSet()
        var extras by remember { mutableStateOf(ActionPlatform.routineExtras()) }
        val pin: (ActionInfo) -> Unit = { action ->
            notice = if (ActionPlatform.pin(action)) "Asked the launcher to add “${action.label}”." else "This launcher cannot pin shortcuts."
        }
        (ROUTINE_SHORTCUTS.map { (id, label) -> id to label } + extras.map { id -> id to (actions.firstOrNull { it.id == id }?.label ?: id) }).forEach { (id, label) ->
            val row = actions.firstOrNull { it.id == id }
            SheetRow(title = label, sub = row?.let { if (it.available) it.reason else "Unavailable: ${it.reason ?: "unknown"}" }
                ?: if (actions.isEmpty()) null else "Not offered by this helm",
                onTap = if (ActionPlatform.supported && row != null) ({ pin(row) }) else null)
        }
        if (ActionPlatform.supported) {
            Text("Tap one to add it to the home screen. Gates and the full goodbye run without asking again, so place them with care.",
                style = MaterialTheme.typography.bodySmall, color = Palette.TextGhost)
            SheetRow(title = "Renew action shortcuts", sub = "If a shortcut leaked: home-screen icons and Tasker picks made before stop working") {
                notice = ActionPlatform.resetShortcuts()
            }
        }

        SettingRow(label = "Every action", value = if (actions.isEmpty()) null else actions.size.toString(), disclosure = true, onTap = { showAll = !showAll })
        if (showAll) {
            if (ActionPlatform.supported) Text("Tap an action to add it to Routines (room for ${ActionPlatform.routineRoom()} beyond the fixed ones) or to take it out again.",
                style = MaterialTheme.typography.bodySmall, color = Palette.TextGhost)
            actions.groupBy { it.group }.forEach { (group, rows) ->
                Text(group, style = MaterialTheme.typography.labelMedium, color = Palette.TextFaint)
                rows.forEach { action ->
                    val inRoutines = action.id in fixed || action.id in extras
                    SheetRow(title = action.label,
                        sub = listOfNotNull(action.id, if (inRoutines) "in Routines" else null, action.reason?.takeIf { it.isNotBlank() }).joinToString(" · "),
                        dry = !action.available, current = inRoutines,
                        onTap = if (ActionPlatform.supported) ({ notice = ActionPlatform.toggleRoutineExtra(action); extras = ActionPlatform.routineExtras() }) else null)
                }
            }
        }

        // ---------------------------------------------------------- gates
        SettingsSectionLabel("Gates from shortcuts, routines and tiles")
        val current = settings?.get("settings") as? JsonObject
        val rule = current?.get("unattendedSessionGatesNearHome")?.jsonPrimitive?.contentOrNull ?: "off"
        SettingRow(label = "Require phone near home", switch = rule != "off", enabled = !busy, onTap = {
            guarded("Couldn’t save the near-home rule.") {
                settings = client.updateActionSettings(buildJsonObject { put("unattendedSessionGatesNearHome", if (rule == "off") "reported" else "off") })
            }
        })
        val home = current?.get("home") as? JsonObject
        val tracked = settings?.get("tracked") as? JsonObject
        SheetRow(title = if (home == null) "Set home to where this phone is" else "Home is set (${home["radiusMeters"]?.jsonPrimitive?.doubleOrNull?.toInt() ?: 300} m)",
            sub = tracked?.let { fix -> fix["distanceFromHomeMeters"]?.jsonPrimitive?.longOrNull?.let { "The helm last saw this phone $it m from home." } }
                ?: "Uses the phone’s latest location the helm received (Automations › Use location).") {
            guarded("Couldn’t set home.") { settings = client.updateActionSettings(buildJsonObject { putJsonObject("homeFromTracked") { put("radiusMeters", 300) } }); notice = "Home saved." }
        }
        Text("When on, a gate shortcut, routine or tile only works within the home radius, judged by the location the phone sends with it (Tiller needs location access). A tap inside Tiller is never limited. Action keys have their own, stricter rule.",
            style = MaterialTheme.typography.bodySmall, color = Palette.TextGhost)

        // ---------------------------------------------------------- tasker
        SettingsSectionLabel("Tasker, MacroDroid, scripts")
        val live = keys.filter { it["revokedAt"]?.jsonPrimitive?.longOrNull == null }
        live.forEach { key ->
            val id = key["id"]?.jsonPrimitive?.contentOrNull ?: return@forEach
            val gates = key["gates"]?.jsonArray?.size ?: 0
            SheetRow(title = key["label"]?.jsonPrimitive?.contentOrNull ?: "Action key",
                sub = "${if (gates > 0) "may open gates · near home: ${key["nearHome"]?.jsonPrimitive?.contentOrNull}" else "no gates"} · tap to revoke") {
                guarded("Couldn’t revoke the key.") {
                    client.revokeActionKey(id)
                    if (ActionPlatform.hasKey()) ActionPlatform.saveKey(null)
                    keys = client.actionKeys()["keys"]?.jsonArray?.mapNotNull { it as? JsonObject }.orEmpty()
                    notice = "Key revoked. Anything still using it now gets 401."
                }
            }
        }
        if (ActionPlatform.supported) SettingRow(label = "Let the new key open gates", switch = gatesForTasker, onTap = { gatesForTasker = !gatesForTasker })
        SheetRow(title = "Create an action key", sub = if (gatesForTasker) "Gates: main, Gate B, Trio, auto · near-home rule: helm saw it · 6 per hour" else "Lights, curtains, AC, TV, audio, routines — no gates") {
            guarded("Couldn’t create a key.") {
                val minted = client.mintActionKey(buildJsonObject {
                    put("label", if (ActionPlatform.supported) "Tasker on this phone" else "Script key")
                    if (gatesForTasker) put("gates", "all")
                })
                val token = minted["token"]?.jsonPrimitive?.contentOrNull ?: error("The helm did not return a key.")
                ActionPlatform.saveKey(token)
                ActionPlatform.copy(token, sensitive = true)
                keys = client.actionKeys()["keys"]?.jsonArray?.mapNotNull { it as? JsonObject }.orEmpty()
                notice = "Key copied to the clipboard — paste it into Tasker now; it is not shown again."
            }
        }
        if (ActionPlatform.supported) {
            Text("Simplest: Tasker “Shortcut” or MacroDroid “Launch Shortcut” › Tiller action — no key needed, gates excepted. Gates, Send Intent and HTTP use the key.",
                style = MaterialTheme.typography.bodySmall, color = Palette.TextGhost)
            SheetRow(title = "Copy a Tasker example", sub = "Send Intent for “All lights off”") {
                ActionPlatform.copy(taskerSnippet("online.luchik.helm", "lights.all.off", needsConfirm = false), sensitive = false)
                notice = "Example copied."
            }
            SettingsSectionLabel("Quick Settings")
            SheetRow(title = "Add the Main gate tile", sub = "Asks to unlock before it opens") { notice = if (ActionPlatform.addTile("gate")) null else "Add it from the Quick Settings editor (Android 13+ can ask)." }
            SheetRow(title = "Add the Lights off tile") { notice = if (ActionPlatform.addTile("lights")) null else "Add it from the Quick Settings editor (Android 13+ can ask)." }
        }
        SmartThingsSettings(client)
    }
}
