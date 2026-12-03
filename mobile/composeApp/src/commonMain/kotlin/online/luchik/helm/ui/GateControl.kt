package online.luchik.helm.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.nowMs

/** The PalGate gates the app offers, as the helm names them (server/src/palgate.ts). */
internal val GateIds = listOf("btzet", "shlomi", "trio")

internal fun gateTitle(gate: String): String = when (gate) {
    "trio" -> tr("Third gate")
    "shlomi" -> tr("Gate B gate")
    else -> tr("Main gate")
}

private fun gateWhere(gate: String): String? = if (gate == "trio") tr("Site C") else null

/** Where a hold is: drives the words and the fill. The helm's answer arrives as `gateState`. */
internal enum class HoldPhase { Idle, Holding, Armed, TooShort, KeyArmed }

/**
 * How long the hold lasts: the user's own long-press setting plus half a second, never under
 * 0.9 s — Android lets people slow long-press to 1 or 1.5 s, and a gate should respect that.
 */
@Composable
internal fun gateHoldMillis(): Int =
    (LocalViewConfiguration.current.longPressTimeoutMillis + 500).toInt().coerceIn(900, 2_500)

/** The words under the gate's name. */
internal fun gateWords(phase: HoldPhase, gateState: String?, mine: Boolean): String = when {
    mine && gateState == "opening" -> tr("Sending the open command…")
    mine && gateState?.startsWith("sent") == true -> tr("Accepted by PalGate · check the gate")
    mine && gateState != null -> gateState + " · " + tr("hold to try again")
    phase == HoldPhase.Armed -> tr("Let go to open · slide away to cancel")
    phase == HoldPhase.Holding -> tr("Keep holding…")
    phase == HoldPhase.TooShort -> tr("Hold until the bar fills")
    phase == HoldPhase.KeyArmed -> tr("Press again to open")
    else -> tr("Hold to open")
}

/**
 * One gate, opened by holding. The row fills left to right for [holdMillis]; ticks at a third and
 * two thirds, a confirm when it is full — and the gate opens only when the finger then lets go
 * (WCAG 2.5.2: the action completes on the up-event, so sliding away still cancels). Moving more
 * than the touch slop at any point cancels, so a scroll can never open a gate. TalkBack gets an
 * explicit "Open …" action; a keyboard presses Enter twice.
 *
 * [gateState] is the session's last gate answer; [mine] says whether that answer belongs to this
 * row (a sheet with three gates shows it only on the one that was opened).
 */
@Composable
internal fun GateHoldRow(
    gate: String,
    gateState: String?,
    onOpen: (String) -> Unit,
    modifier: Modifier = Modifier,
    mine: Boolean = true,
    holdMillis: Int = gateHoldMillis(),
) {
    val metrics = controlMetrics()
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val progress = remember { Animatable(0f) }
    var phase by remember { mutableStateOf(HoldPhase.Idle) }
    var keyArmedAt by remember { mutableLongStateOf(0L) }
    val open by rememberUpdatedState(onOpen)
    val answer by rememberUpdatedState(gateState)
    val busy = gateState == "opening"
    val pressScale by animateFloatAsState(
        if (phase == HoldPhase.Holding || phase == HoldPhase.Armed) 0.985f else 1f,
        Motion.specOrSnap(Motion.press), label = "gatePress",
    )
    val failed = mine && gateState != null && !busy && !gateState.startsWith("sent")
    val title = gateTitle(gate)

    // The fill stays full while the command is out, then drains when the helm has answered.
    LaunchedEffect(gateState, mine) {
        if (!busy && phase != HoldPhase.Holding && phase != HoldPhase.Armed) progress.animateTo(0f, Motion.specOrSnap(Motion.glide))
    }
    LaunchedEffect(phase) {
        if (phase == HoldPhase.TooShort || phase == HoldPhase.KeyArmed) {
            delay(if (phase == HoldPhase.KeyArmed) 4_000 else 2_400)
            phase = HoldPhase.Idle
        }
    }
    val words = gateWords(phase, gateState, mine)
    val ink by animateColorAsState(
        when {
            failed -> Palette.Bad
            phase == HoldPhase.Armed || (mine && busy) -> Palette.Accent
            else -> Palette.TextFaint
        },
        Motion.specOrSnap(Motion.snapColor), label = "gateInk",
    )

    Box(
        modifier
            .fillMaxWidth()
            .heightIn(min = metrics.rowMinHeight)
            .graphicsLayer { scaleX = pressScale; scaleY = pressScale }
            .clip(RoundedCornerShape(metrics.corner))
            .drawBehind {
                drawRect(Palette.Surface)
                val p = progress.value
                if (p > 0.001f) {
                    drawRect(Palette.Accent.copy(alpha = 0.12f + 0.10f * p), size = Size(size.width * p, size.height))
                    if (p < 0.999f) {
                        val edge = 2.dp.toPx()
                        drawRect(Palette.Accent.copy(alpha = 0.85f), topLeft = Offset(size.width * p - edge / 2, 0f), size = Size(edge, size.height))
                    }
                }
            }
            .pointerInput(gate, busy, holdMillis) {
                if (busy) return@pointerInput
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    phase = HoldPhase.Holding
                    val fill = scope.launch {
                        var ticks = 0
                        progress.snapTo(0f)
                        progress.animateTo(1f, tween(holdMillis, easing = LinearEasing)) {
                            // Stronger as it nears the end (Android haptics principles).
                            val third = (value * 3).toInt()
                            if (third in 1..2 && third > ticks) {
                                ticks = third
                                haptics.performHapticFeedback(if (third == 1) HapticFeedbackType.SegmentFrequentTick else HapticFeedbackType.SegmentTick)
                            }
                        }
                        phase = HoldPhase.Armed
                        haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                    }
                    var cancelled = false
                    while (true) {
                        val event = awaitPointerEvent()
                        val change = event.changes.firstOrNull { it.id == down.id }
                        if (change == null) { cancelled = true; break }
                        if (!change.pressed) break
                        if (change.isConsumed || (change.position - down.position).getDistance() > viewConfiguration.touchSlop) {
                            cancelled = true
                            break
                        }
                    }
                    fill.cancel()
                    if (!cancelled && phase == HoldPhase.Armed) {
                        phase = HoldPhase.Idle
                        open(gate)
                        // If the session refused to send (it was already busy), do not leave a full bar.
                        scope.launch {
                            delay(1_500)
                            if (answer == null) progress.animateTo(0f, Motion.specOrSnap(Motion.glide))
                        }
                    } else {
                        phase = if (cancelled) HoldPhase.Idle else HoldPhase.TooShort
                        scope.launch { progress.animateTo(0f, Motion.specOrSnap(Motion.glide)) }
                    }
                }
            }
            .onPreviewKeyEvent { event ->
                val press = event.type == KeyEventType.KeyDown && (event.key == Key.Enter || event.key == Key.Spacebar || event.key == Key.NumPadEnter)
                if (!press || busy) return@onPreviewKeyEvent false
                // A keyboard cannot hold (WCAG 2.1.1): two presses within four seconds instead.
                if (phase == HoldPhase.KeyArmed && nowMs() - keyArmedAt < 4_000) {
                    phase = HoldPhase.Idle
                    open(gate)
                } else {
                    keyArmedAt = nowMs()
                    phase = HoldPhase.KeyArmed
                }
                true
            }
            .focusable()
            .semantics(mergeDescendants = true) {
                role = Role.Button
                contentDescription = listOfNotNull(title, gateWhere(gate)).joinToString(", ")
                stateDescription = words
                // A tap explains; it never opens. The opening paths are the hold, the long-press
                // action (double-tap and hold) and the named custom action.
                onClick(label = tr("Explain how to open")) { phase = HoldPhase.TooShort; true }
                onLongClick(label = "${tr("Open")} $title") { if (!busy) open(gate); true }
                customActions = listOf(CustomAccessibilityAction("${tr("Open")} $title") { if (!busy) open(gate); true })
            }
            .padding(horizontal = 16.dp, vertical = 10.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            StrokeIcon(Glyph.Gate, ink, metrics.glyph)
            Spacer(Modifier.width(14.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(title, color = Palette.Text, fontSize = metrics.nameSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    gateWhere(gate)?.let {
                        Text(" · $it", color = Palette.TextFaint, fontSize = metrics.nameSize, maxLines = 1)
                    }
                }
                StateLine(
                    words,
                    color = if (failed) Palette.Bad else if (phase == HoldPhase.Armed) Palette.Accent else Palette.TextFaint,
                    size = metrics.stateSize,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            when {
                mine && busy -> RunSpinner(size = if (metrics.car) 20.dp else 16.dp, color = Palette.Accent)
                mine && gateState?.startsWith("sent") == true -> StrokeIcon(Glyph.Check, Palette.Accent, if (metrics.car) 22.dp else 16.dp)
            }
        }
    }
}

/**
 * The empty chat's gate row: the main gate by default, a key beside it to pick another — picking
 * selects, it never opens; opening is always the hold. The pick returns to the main gate after
 * thirty quiet seconds or once its command has been answered.
 */
@Composable
internal fun PalGateRow(session: HelmSession, modifier: Modifier = Modifier) {
    val metrics = controlMetrics()
    var selected by remember { mutableStateOf("btzet") }
    var menuOpen by remember { mutableStateOf(false) }
    val carMenu = LocalCarPicker.current
    val inCar = LocalSheetHost.current == SheetHost.Car
    val state = session.gateState
    var answered by remember { mutableStateOf(false) }
    LaunchedEffect(state) {
        if (state != null && state != "opening") answered = true
        if (state == null && answered) { answered = false; selected = "btzet" }
    }
    LaunchedEffect(selected, state) {
        if (selected != "btzet" && state == null) { delay(30_000); selected = "btzet" }
    }
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        GateHoldRow(selected, state, onOpen = { session.openGate(it) }, modifier = Modifier.weight(1f))
        Box {
            HouseKey(
                label = null,
                glyph = Glyph.ChevronDown,
                enabled = state != "opening",
                description = tr("Choose another gate"),
                height = metrics.rowMinHeight,
                modifier = Modifier.width(if (metrics.car) 76.dp else 48.dp),
                onClick = {
                    // The car display rejects popup windows (see SheetHost), so the list opens as
                    // a hosted TillerSheet page there.
                    if (inCar) {
                        carMenu.open(CarPickerSpec(
                            tr("Gate"),
                            GateIds.map { CarPickerOption(it, gateTitle(it), gateWhere(it), Glyph.Gate) },
                            selected = selected,
                            onPick = { selected = it },
                        ))
                    } else menuOpen = true
                },
            )
            if (!inCar) DropdownMenu(
                expanded = menuOpen,
                onDismissRequest = { menuOpen = false },
                shape = RoundedCornerShape(20.dp),
                containerColor = Palette.Raised,
                tonalElevation = 0.dp,
                modifier = Modifier.widthIn(min = 220.dp, max = 300.dp),
            ) {
                Text(
                    tr("Gate to hold"),
                    style = MaterialTheme.typography.labelMedium,
                    color = Palette.TextFaint,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                )
                val check: @Composable () -> Unit = { StrokeIcon(Glyph.Check, Palette.Accent, 14.dp) }
                GateIds.forEach { gate ->
                    DropdownMenuItem(
                        text = {
                            Text(
                                listOfNotNull(gateTitle(gate), gateWhere(gate)).joinToString(" · "),
                                style = MaterialTheme.typography.bodyLarge,
                                color = if (gate == selected) Palette.Accent else Palette.Text,
                            )
                        },
                        trailingIcon = if (gate == selected) check else null,
                        onClick = { menuOpen = false; selected = gate },
                    )
                }
            }
        }
    }
}

/** The launcher's gate page: every gate as its own hold row, no dialog — the hold is the confirmation. */
@Composable
internal fun GateHoldList(session: HelmSession, modifier: Modifier = Modifier) {
    val metrics = controlMetrics()
    var last by remember { mutableStateOf<String?>(null) }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(if (metrics.car) CarGap else 10.dp)) {
        GateIds.forEach { gate ->
            GateHoldRow(
                gate,
                session.gateState,
                mine = last == gate,
                onOpen = {
                    last = it
                    session.openGate(it)
                },
            )
        }
    }
}

/** Shown under a gate list: what the hold does and what the answer means. */
@Composable
internal fun GateFootnote(modifier: Modifier = Modifier) {
    Text(
        tr("Check that it is safe to move the gate. PalGate accepting the command is not a reading of the gate's position."),
        color = Palette.TextFaint,
        fontSize = if (controlMetrics().car) 15.sp else 12.sp,
        lineHeight = if (controlMetrics().car) 20.sp else 17.sp,
        modifier = modifier,
    )
}
