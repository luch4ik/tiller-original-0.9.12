package online.luchik.helm.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import online.luchik.helm.state.InfraredControl
import online.luchik.helm.state.InfraredRemote
import online.luchik.helm.state.InfraredState
import online.luchik.helm.state.infraredControls

/**
 * Learned infrared remotes. IR is one-way: a press is one command and nothing reports back, so the
 * section says that once; a key spins while its command is out and shows a check when the helm
 * accepted it — accepted, never "done".
 */
@Composable
fun InfraredSection(state: InfraredState, kind: String? = null) {
    val scope = rememberCoroutineScope()
    val remotes = state.remotes?.filter { (kind == null || it.kind == kind) && (it.kind != "tv" || it.keys.isNotEmpty()) }
    Column(Modifier.fillMaxWidth()) {
        RoomLabel(if (kind == "ac") "ac remote" else "remotes", trailing = tr("one press, one command"))
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.spacedBy(if (controlMetrics().car) 18.dp else 14.dp),
        ) {
            val error = state.error
            when {
                error != null -> StatusNote(
                    tr("Infrared remotes unavailable"),
                    detail = tr("Check the IR blaster and the home bridge."),
                    tone = NoteTone.Failed,
                    action = tr("Retry"), actionBusy = state.loading,
                    onAction = { scope.launch { state.refresh() } },
                )
                remotes == null -> RemoteSkeleton()
                remotes.isEmpty() -> StatusNote(tr("No learned remotes"), detail = tr("Learn buttons in the IR blaster's app first."))
                else -> remotes.forEach { remote -> RemoteBlock(state, remote) }
            }
        }
    }
}

private fun remoteGlyph(remote: InfraredRemote): Glyph = when (remote.kind) {
    "ac" -> Glyph.Flake
    "tv" -> Glyph.Screen
    else -> Glyph.Speaker
}

private fun keyGlyph(control: InfraredControl): Glyph? = when (control.label) {
    "Power toggle", "On", "Off" -> Glyph.Power
    "Volume down" -> Glyph.Minus
    "Volume up" -> Glyph.Plus
    "Mute" -> Glyph.Mute
    "Input" -> Glyph.Input
    "Play", "Play / pause" -> Glyph.Play
    "Pause" -> Glyph.Pause
    "Stop" -> Glyph.Stop
    else -> null
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RemoteBlock(state: InfraredState, remote: InfraredRemote) {
    val metrics = controlMetrics()
    val busy = state.isBusy(remote)
    val message = state.messages[remote.id]
    var last by remember(remote.id) { mutableStateOf<String?>(null) }
    var accepted by remember(remote.id) { mutableStateOf<String?>(null) }
    LaunchedEffect(message) {
        if (message?.startsWith("Command accepted") == true) {
            accepted = last
            delay(1_600)
            accepted = null
        }
    }
    val controls = infraredControls(remote)
    val enabled = state.error == null && remote.available && !busy
    val name = if (remote.kind == "audio" && remote.name.equals("audio", ignoreCase = true)) tr("Soundbar / audio") else remote.name

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.width(metrics.gutter)) { StrokeIcon(remoteGlyph(remote), Palette.TextFaint, metrics.glyph) }
            Column(Modifier.weight(1f)) {
                Text(name, color = Palette.Text, fontSize = metrics.nameSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    remote.reason ?: if (remote.kind == "ac") tr("learned presets · no readback") else tr("no readback · check the device"),
                    color = Palette.TextFaint,
                    fontSize = metrics.stateSize,
                    maxLines = 2,
                )
            }
        }
        if (controls.isEmpty()) {
            Text(tr("No learned keys yet"), color = Palette.TextGhost, fontSize = 12.sp, modifier = Modifier.padding(start = metrics.gutter))
        }
        controls.groupBy { it.group }.forEach { (group, keys) ->
            val groupKeys: @Composable (Modifier) -> Unit = { keyModifier ->
                keys.forEach { control ->
                    val confirmed = accepted == control.key
                    HouseKey(
                        label = tr(control.label),
                        glyph = if (confirmed) Glyph.Check else keyGlyph(control),
                        lit = confirmed,
                        busy = busy && last == control.key,
                        enabled = enabled,
                        description = "$name ${tr(control.label)}",
                        modifier = keyModifier,
                        onClick = { if (state.send(remote, control.key)) last = control.key },
                    )
                }
            }
            Column(Modifier.fillMaxWidth().padding(start = metrics.gutter), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (controls.size > keys.size) {
                    Text(tr(group).lowercase(), color = Palette.TextGhost, fontFamily = Fonts.mono(), fontSize = if (metrics.car) 13.sp else 11.sp)
                }
                // A short group reads as one bar (− mute +); a long one wraps.
                if (keys.size <= 3) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        groupKeys(Modifier.weight(1f))
                    }
                } else {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        groupKeys(Modifier.widthIn(min = if (metrics.car) 132.dp else 96.dp))
                    }
                }
            }
        }
        message?.takeUnless { busy }?.let { words ->
            val ok = words.startsWith("Command accepted")
            Row(Modifier.padding(start = metrics.gutter), verticalAlignment = Alignment.CenterVertically) {
                StrokeIcon(if (ok) Glyph.Check else Glyph.Alert, if (ok) Palette.TextFaint else Palette.Bad, 12.dp)
                Text(
                    if (ok) tr("sent · check the device") else tr(words),
                    color = if (ok) Palette.TextFaint else Palette.Bad,
                    fontSize = if (metrics.car) 14.sp else 12.sp,
                    modifier = Modifier.padding(start = 8.dp),
                )
            }
        }
    }
}

@Composable
private fun RemoteSkeleton() {
    val metrics = controlMetrics()
    val body: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.width(metrics.gutter)) { Box(Modifier.size(metrics.glyph).skeleton(metrics.glyph / 2)) }
                Box(Modifier.fillMaxWidth(.4f).height(12.dp).skeleton(4.dp))
            }
            Row(Modifier.fillMaxWidth().padding(start = metrics.gutter), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                repeat(3) { Box(Modifier.weight(1f).height(metrics.keyHeight).skeleton(metrics.corner)) }
            }
        }
    }
    if (metrics.car) body() else SkeletonGroup(body)
}
