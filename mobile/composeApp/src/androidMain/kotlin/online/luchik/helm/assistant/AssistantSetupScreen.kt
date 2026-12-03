package online.luchik.helm.assistant

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import online.luchik.helm.ClapLight
import online.luchik.helm.ui.Palette
import online.luchik.helm.ui.TillerTheme

internal class SetupStatus {
    var text by mutableStateOf("")
}

internal data class SetupAction(val label: String, val run: () -> Unit)

@Composable
internal fun AssistantSetupScreen(
    status: SetupStatus,
    actions: List<SetupAction>,
    settings: AmbientConfig,
    lights: List<ClapLight>,
    change: (AmbientConfig) -> Unit,
    loadLights: () -> Unit,
) {
    var listener by remember { mutableStateOf(WakeService.status) }
    var result by remember { mutableStateOf(WakeService.lastResult) }
    LaunchedEffect(Unit) {
        while (true) { listener = WakeService.status; result = WakeService.lastResult; delay(750) }
    }
    fun action(prefix: String) = actions.first { it.label.startsWith(prefix) }
    TillerTheme {
        Scaffold(containerColor = Palette.Canvas, modifier = Modifier.fillMaxSize(), bottomBar = {
            Surface(color = Palette.Raised) {
                Text(status.text, color = Palette.Text, style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 22.dp, vertical = 14.dp).semantics { liveRegion = LiveRegionMode.Polite })
            }
        }) { insets ->
            Column(Modifier.padding(insets).verticalScroll(rememberScrollState()).padding(horizontal = 22.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("Your assistant", style = MaterialTheme.typography.headlineMedium, color = Palette.Text, modifier = Modifier.weight(1f))
                    TextButton(onClick = action("Back").run) { Text("Done") }
                }
                Text("A shortcut to your voice and your home.", color = Palette.TextFaint)
                SetupCard("Digital assistant") {
                    Text("Choose Tiller for your system assistant gesture. Long-press the Tiller icon for Gate, Curtains, AC or Voice. Drag a shortcut onto your home screen for direct access. Shortcuts open controls; they never move devices by themselves.", color = Palette.TextFaint)
                    Button(onClick = action("Choose default").run, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Choose Tiller in Android settings") }
                }
                SetupCard("Say “Hey Tiller” — or your own phrase") {
                    SetupSwitch("Wake phrase", settings.wakeEnabled) { change(settings.copy(wakeEnabled = it)) }
                    Text("Train the same 1–3 second phrase three times. Matching stays on this phone; this is not voice identification.", color = Palette.TextFaint)
                    OutlinedButton(onClick = action("Record phrase").run, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Record a phrase sample") }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onClick = action("Test phrase").run) { Text("Test locally") }
                        TextButton(onClick = action("Delete trained").run) { Text("Delete samples") }
                    }
                }
                SetupCard("Double clap · lights off") {
                    SetupSwitch("Enable double clap", settings.clapEnabled) { change(settings.copy(clapEnabled = it)) }
                    Text("Two sharp claps, about half a second apart. Only your selected lighting circuits turn off. Never toggles lights on, opens a gate, or sends IR.", color = Palette.TextFaint)
                    OutlinedButton(onClick = action("Test double clap").run, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Test detection · no light commands") }
                    if (settings.clapEnabled) {
                        OutlinedButton(onClick = loadLights, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Read available lighting circuits") }
                        Text("Select only switches wired to lights · ${settings.lights.size}/12 selected", style = MaterialTheme.typography.labelMedium, color = Palette.TextFaint)
                        if (lights.isEmpty()) Text("Load your devices to choose lights. No command is sent during setup.", color = Palette.TextFaint)
                        lights.forEach { light ->
                            val checked = settings.lights.any { it.deviceId == light.deviceId && it.code == light.code }
                            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(checked, enabled = checked || settings.lights.size < 12, role = Role.Checkbox, onValueChange = { selected ->
                                    change(settings.copy(lights = if (selected) settings.lights + light else settings.lights.filterNot { it.deviceId == light.deviceId && it.code == light.code }))
                                }), verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked, null, enabled = checked || settings.lights.size < 12)
                                Text(light.label, modifier = Modifier.weight(1f), color = Palette.Text)
                            }
                        }
                        SetupSwitch("Allow selected lights-off while locked", settings.allowLockedClaps) { change(settings.copy(allowLockedClaps = it)) }
                        Text("Off by default. Nearby people or TV audio can trigger sound controls; claps are not authentication. Pauses during phone calls and music playing on this phone.", style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                    }
                }
                SetupCard("Screen-off listening") {
                    Text("Starts only when you ask. Keeps a visible microphone notification and uses battery. No restart after reboot. Unlock before spoken requests or gate controls.", color = Palette.TextFaint)
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        for (minutes in listOf(30, 120)) FilterChip(selected = settings.minutes == minutes, onClick = { change(settings.copy(minutes = minutes)) }, label = { Text(if (minutes == 30) "30 minutes" else "2 hours") })
                    }
                    Text(if (listener == "off") "Listener off" else listener, style = MaterialTheme.typography.titleSmall, color = if (listener == "off") Palette.TextFaint else Palette.Accent,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                    if (result != "Not started") Text(result, style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Button(onClick = action("Enable screen-off").run, enabled = listener == "off" && (settings.wakeEnabled || settings.clapEnabled), modifier = Modifier.weight(1f).heightIn(min = 48.dp)) { Text("Start listening") }
                        OutlinedButton(onClick = action("Stop listening").run, modifier = Modifier.weight(1f).heightIn(min = 48.dp)) { Text("Stop") }
                    }
                }
                Text("Only acoustic templates stay on the phone. After a wake match, unlocked spoken requests go to your workspace. Stopping releases the microphone; already-submitted requests can continue in chat.", style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
            }
        }
    }
}

@Composable
private fun SetupCard(title: String, content: @Composable ColumnScope.() -> Unit) {
    Surface(color = Palette.Raised, shape = RoundedCornerShape(24.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(title, style = MaterialTheme.typography.titleMedium, color = Palette.Text)
            content()
        }
    }
}

@Composable
private fun SetupSwitch(label: String, checked: Boolean, change: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(checked, role = Role.Switch, onValueChange = change), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(label, modifier = Modifier.weight(1f), color = Palette.Text)
        Switch(checked, null)
    }
}
