package online.luchik.helm.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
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
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import online.luchik.helm.state.AcCommand
import online.luchik.helm.state.AcSnapshot
import online.luchik.helm.state.AirConditionerState
import online.luchik.helm.state.acFans
import online.luchik.helm.state.acModes
import online.luchik.helm.state.ago
import online.luchik.helm.state.nowMs

/**
 * The living-room AC. Nothing reads the unit back: every state shown is the controller's memory of
 * the last accepted command, and the section says so once, in its label. Temperature taps
 * accumulate and leave as one command after a short pause — the controller takes one IR command at
 * a time, so a burst of taps used to lose all but the first.
 */
@Composable
fun AirConditionerControls(state: AirConditionerState) {
    val scope = rememberCoroutineScope()
    val ac = state.snapshot
    var target by remember { mutableStateOf<Int?>(null) }
    LaunchedEffect(target) {
        val wanted = target ?: return@LaunchedEffect
        delay(650)
        while (state.busy || state.loading) delay(100)
        val current = state.snapshot
        val sent = current != null && current.temp != wanted && state.send(AcCommand("set", temp = wanted))
        while (sent && state.busy) delay(100)
        if (target == wanted) target = null
    }
    Column(Modifier.fillMaxWidth()) {
        RoomLabel("climate", trailing = tr("remembered, not read back"))
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.spacedBy(if (controlMetrics().car) 16.dp else 12.dp),
        ) {
            val error = state.error
            when {
                ac == null && error != null -> StatusNote(
                    tr("AC control unavailable"),
                    detail = tr("The home bridge did not answer for the AC."),
                    tone = NoteTone.Failed,
                    action = tr("Retry"), actionBusy = state.loading,
                    onAction = { scope.launch { state.refresh() } },
                )
                ac == null -> ClimateSkeleton()
                else -> AcBody(state, ac, target, onTarget = { target = it })
            }
            if (ac != null && error != null) {
                StatusNote(
                    error,
                    tone = NoteTone.Failed,
                    action = tr("Refresh"), actionBusy = state.loading,
                    onAction = { scope.launch { state.refresh() } },
                )
            }
            CommandEcho(busy = state.busy, busyWords = tr("Sending one AC command…"), message = state.message)
        }
    }
}

/** The controller's memory, said as memory: "last set: on · heat · fan high · 19d ago". */
private fun acWords(ac: AcSnapshot): String {
    val age = ac.ageS?.let { ago(nowMs() / 1000 - it, nowMs()) }?.takeIf { it.isNotEmpty() && it != "now" }?.let { "$it ${tr("ago")}" }
    return when (ac.power) {
        "unknown" -> listOfNotNull(tr("power unknown"), age).joinToString(" · ")
        else -> tr("last set") + ": " + listOfNotNull(
            tr(ac.power),
            tr(ac.mode),
            "${tr("fan")} ${tr(ac.fan)}",
            if (ac.timers.isNotEmpty()) tr("off timer set") else null,
            age,
        ).joinToString(" · ")
    }
}

@Composable
private fun AcBody(state: AirConditionerState, ac: AcSnapshot, target: Int?, onTarget: (Int) -> Unit) {
    val metrics = controlMetrics()
    val haptics = LocalHapticFeedback.current
    val ready = !state.busy && !state.loading && state.error == null
    // Old memory is treated like no memory: the power is a toggle IR code (IR-BACKEND-2026-10-11),
    // so a wrong memory makes "Turn off" switch the AC on. Ask first, then offer controls.
    val known = ac.power != "unknown" && !ac.stale
    val on = ac.power == "on"
    val enabled = ready && known
    var powerSent by remember { mutableStateOf(false) }
    LaunchedEffect(state.busy) { if (!state.busy) powerSent = false }

    Row(Modifier.fillMaxWidth().heightIn(min = metrics.rowMinHeight), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.width(metrics.gutter)) { StrokeIcon(Glyph.Flake, if (on) Palette.Accent else Palette.TextFaint, metrics.glyph) }
        Column(Modifier.weight(1f)) {
            Text(tr("Air conditioner"), color = Palette.Text, fontSize = metrics.nameSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
            StateLine(acWords(ac), color = if (known) Palette.TextFaint else Palette.Warn, size = metrics.stateSize)
            if (!known) {
                Text(
                    tr("remembered, not read from the AC"),
                    color = Palette.TextGhost,
                    fontSize = if (metrics.car) 14.sp else 11.5.sp,
                    maxLines = 1,
                )
            }
        }
        if (known) {
            Box(
                Modifier
                    .heightIn(min = 48.dp)
                    .pressable(scaleTo = 0.95f, enabled = enabled, haptic = false) {
                        haptics.performHapticFeedback(if (on) HapticFeedbackType.ToggleOff else HapticFeedbackType.ToggleOn)
                        powerSent = state.send(AcCommand(if (on) "off" else "on"))
                    }
                    .semantics {
                        role = Role.Switch
                        contentDescription = tr("Air conditioner power")
                        stateDescription = tr(ac.power)
                        toggleableState = ToggleableState(on)
                    }
                    .padding(start = 10.dp),
                contentAlignment = Alignment.Center,
            ) {
                ToggleSwitch(on, enabled = ready, busy = state.busy && powerSent, width = metrics.switchWidth, height = metrics.switchHeight)
            }
        }
    }

    if (!known) {
        StatusNote(
            if (ac.power == "unknown") tr("Tiller doesn't know if the AC is on")
                else ac.staleReason ?: tr("The AC's remembered state is old"),
            detail = if (ac.power == "unknown" || ac.staleReason == null) {
                tr("The AC can't report its real state. Look at the unit and tell Tiller what it is doing — nothing is sent to the AC.")
            } else {
                tr("Look at the unit and tell Tiller what it is doing — nothing is sent to the AC.")
            },
            tone = NoteTone.Attention,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("on", "off").forEach { power ->
                HouseKey(
                    label = tr(if (power == "on") "It's on" else "It's off"),
                    enabled = ready,
                    modifier = Modifier.weight(1f),
                    onClick = { state.send(AcCommand("sync", power = power)) },
                )
            }
        }
        return
    }

    val shown = target ?: ac.temp
    Stepper(
        value = "$shown°",
        unitHint = when {
            target != null -> tr("setting…")
            on -> tr("target temperature")
            else -> tr("kept for the next turn-on")
        },
        minusDescription = tr("Colder"),
        plusDescription = tr("Warmer"),
        onMinus = { onTarget((shown - 1).coerceAtLeast(16)) },
        onPlus = { onTarget((shown + 1).coerceAtMost(30)) },
        minusEnabled = enabled && shown > 16,
        plusEnabled = enabled && shown < 30,
        pending = target != null,
    )
    ControlLine("mode") {
        SegmentedKeys(acModes, ac.mode, label = { tr(it) }, onSelect = { state.send(AcCommand("set", mode = it)) }, enabled = enabled, groupLabel = tr("AC mode"))
    }
    ControlLine("fan") {
        SegmentedKeys(acFans, ac.fan, label = { tr(it) }, onSelect = { state.send(AcCommand("set", fan = it)) }, enabled = enabled, groupLabel = tr("AC fan"))
    }
    if (on || ac.timers.isNotEmpty()) {
        ControlLine("turn off in") {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (on) listOf(30 to "30 min", 60 to "1 h", 120 to "2 h").forEach { (minutes, words) ->
                    HouseKey(
                        label = tr(words),
                        enabled = enabled,
                        description = "${tr("Turn off in")} ${tr(words)}",
                        modifier = Modifier.weight(1f),
                        onClick = { state.send(AcCommand("timer", timer = "off", minutes = minutes)) },
                    )
                }
                if (ac.timers.isNotEmpty()) HouseKey(
                    label = tr("cancel timer"),
                    enabled = ready,
                    modifier = Modifier.weight(1.4f),
                    onClick = { state.send(AcCommand("timer", timer = "cancel")) },
                )
            }
        }
    }
    // The memory can be wrong (someone used the wall remote): correct it without sending anything.
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(
            tr(if (on) "Memory says on." else "Memory says off."),
            color = Palette.TextFaint,
            fontSize = if (metrics.car) 15.sp else 12.sp,
            modifier = Modifier.weight(1f),
        )
        HouseKey(
            label = tr(if (on) "It's actually off" else "It's actually on"),
            enabled = ready,
            description = tr("Correct the AC memory without sending a command"),
            onClick = { state.send(AcCommand("sync", power = if (on) "off" else "on")) },
        )
    }
}

/** What happened to the last command, in one quiet line: sending, or accepted (never "done"). */
@Composable
internal fun CommandEcho(busy: Boolean, busyWords: String, message: String?) {
    val words = if (busy) busyWords else message ?: return
    val metrics = controlMetrics()
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 2.dp)) {
        if (busy) RunSpinner(size = 12.dp, color = Palette.TextFaint, strokeWidth = 1.5.dp)
        else StrokeIcon(Glyph.Check, Palette.TextFaint, 12.dp)
        Spacer(Modifier.width(8.dp))
        Text(words, color = Palette.TextFaint, fontSize = if (metrics.car) 14.sp else 12.sp, lineHeight = 16.sp)
    }
}

/** Placeholders shaped like a climate/TV block: a row, a big readout, two key lines. */
@Composable
internal fun ClimateSkeleton() {
    val metrics = controlMetrics()
    val body: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(Modifier.fillMaxWidth().heightIn(min = metrics.rowMinHeight), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.width(metrics.gutter)) { Box(Modifier.size(metrics.glyph).skeleton(metrics.glyph / 2)) }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.fillMaxWidth(.42f).height(12.dp).skeleton(4.dp))
                    Box(Modifier.fillMaxWidth(.3f).height(9.dp).skeleton(4.dp))
                }
                Box(Modifier.size(metrics.switchWidth, metrics.switchHeight).skeleton(metrics.switchHeight / 2))
            }
            Box(Modifier.fillMaxWidth().height(metrics.roundKey).skeleton(metrics.corner))
            Box(Modifier.fillMaxWidth().height(metrics.keyHeight).skeleton(metrics.corner))
        }
    }
    if (metrics.car) body() else SkeletonGroup(body)
}
