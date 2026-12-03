package online.luchik.helm.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import online.luchik.helm.AutomationPlatform
import online.luchik.helm.appPlatform
import online.luchik.helm.net.HelmClient

@Composable
fun AutomationSettings(client: HelmClient) {
    var expanded by remember { mutableStateOf(false) }
    var revision by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var rules by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    val scope = rememberCoroutineScope()
    fun load() {
        if (busy) return
        scope.launch {
            busy = true
            try {
                rules = client.automations()["rules"]?.jsonArray?.mapNotNull { it as? JsonObject }.orEmpty()
                problem = null
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { problem = "Couldn’t load automations. Tap Refresh to retry." }
            finally { busy = false }
        }
    }
    SettingRow(label = "Automations", disclosure = true, onTap = {
        expanded = !expanded
        if (expanded) load()
    })
    if (expanded) Column {
        LaunchedEffect(Unit) { while (true) { delay(2_000); revision++ } }
        val enabled = remember(revision) { AutomationPlatform.enabled() }
        val location = remember(revision) { AutomationPlatform.locationEnabled() }
        val status = remember(revision) { AutomationPlatform.status() }
        Text("Ask Hermes: “When this phone connects to my car after 8 AM, do …”. Bluetooth and location collection are optional on this device.",
            style = MaterialTheme.typography.bodySmall, color = Palette.TextDim)
        if (appPlatform() == "android") {
            SettingRow(label = "Use this phone", switch = enabled, onTap = {
                AutomationPlatform.setEnabled(!enabled); revision++
            })
            if (enabled) {
                SheetRow(title = "Bluetooth permission", sub = status) { AutomationPlatform.setEnabled(true); revision++ }
                SettingRow(label = "Use location", switch = location, onTap = {
                    AutomationPlatform.setLocationEnabled(!location); revision++
                })
                if (location) SheetRow(title = "Location collection", sub = "Runs with a persistent notification. Precise location helps rules for smaller areas. Turn this off to stop location rules.") {
                    AutomationPlatform.setLocationEnabled(true); revision++
                }
            } else Text(status, style = MaterialTheme.typography.bodySmall, color = Palette.TextGhost)
        }
        SheetRow(title = if (busy) "Refreshing…" else "Refresh automations", sub = problem) {
            AutomationPlatform.refresh(); revision++; load()
        }
        if (!busy && problem == null && rules.isEmpty()) Text("No rules yet. Create one in a Hermes chat.",
            style = MaterialTheme.typography.bodySmall, color = Palette.TextGhost)
        rules.forEach { rule ->
            val id = rule["id"]?.jsonPrimitive?.contentOrNull ?: return@forEach
            val title = rule["name"]?.jsonPrimitive?.contentOrNull ?: rule["title"]?.jsonPrimitive?.contentOrNull ?: "Automation"
            val active = rule["enabled"]?.jsonPrimitive?.booleanOrNull == true
            SettingRow(label = title, switch = active, enabled = !busy, onTap = {
                scope.launch {
                    busy = true
                    try {
                        client.automationRuleEnabled(id, !active)
                        rules = client.automations()["rules"]?.jsonArray?.mapNotNull { it as? JsonObject }.orEmpty()
                        problem = null
                    } catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { problem = "Couldn’t update this rule. Refresh and try again." }
                    finally { busy = false }
                }
            })
        }
    }
}
