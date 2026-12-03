package online.luchik.helm.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyItemScope
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridItemScope
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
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
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.HomeDevice
import online.luchik.helm.state.HomeEvent
import online.luchik.helm.state.HomeState
import online.luchik.helm.state.ago
import online.luchik.helm.state.isPowerSwitchCode
import online.luchik.helm.state.nowMs

/**
 * The house on one sheet: a live line, the devices by room, climate / TV / remotes, then the
 * activity feed. Accent law: the only saturated ink is what is on (a switch's track, a lit key,
 * a lit glyph) and the "by hand" mark; red only for a command that did not happen, amber only
 * for a house that needs you.
 */
@Composable
fun HomeSheet(session: HelmSession, onDismiss: () -> Unit) {
    val home = session.home

    LaunchedEffect(Unit) {
        launch {
            while (true) {
                home.television.refresh()
                delay(30_000)
            }
        }
        launch {
            while (true) {
                home.airConditioner.refresh()
                delay(30_000)
            }
        }
        launch {
            while (true) {
                home.infrared.refresh()
                delay(30_000)
            }
        }
        home.open()
        // Keeps the helm's 5-minute demand window alive while the sheet is
        // open, and heals any SSE gap. Dies with the sheet.
        var refreshes = 0
        while (true) {
            delay(10_000)
            refreshes++
            if (refreshes % 3 == 0) home.open() else home.rearm()
        }
    }

    TillerSheet("home", onDismiss) {
        HouseControls(session, onDismiss)
    }
}

/** Everything the house sheet shows, without the sheet: rows on a phone, tiles on the car display. */
@Composable
internal fun HouseControls(session: HelmSession, onDismiss: () -> Unit, include: (HomeDevice) -> Boolean = { true }, extras: Boolean = true) {
    val home = session.home
    val watch = remember(home) { ToggleWatch(home) }
    LaunchedEffect(watch) {
        snapshotFlow { watch.inFlight() to home.devices }.collect { watch.settle() }
    }
    val scope = rememberCoroutineScope()
    val refresh: () -> Unit = { scope.launch { home.open() } }
    val devices = home.devices?.filter { include(it) && listsAsDevice(it) }
    val faces = devices?.map { deviceFace(it, home) }
    val byId = devices.orEmpty().associateBy { it.id }
    // Placeholders only while the very first read is young. A read that finished without devices,
    // or one that has taken more than four seconds, gets words and a reason instead — the sheet used
    // to sit on grey bars for as long as the bridge stayed silent, and fall back to them on every
    // periodic retry.
    var slow by remember(home) { mutableStateOf(false) }
    var unanswered by remember(home) { mutableStateOf(false) }
    LaunchedEffect(home) {
        var seen = false
        snapshotFlow { home.loading }.collect { loading ->
            if (loading) seen = true else if (seen && home.devices == null) unanswered = true
        }
    }
    LaunchedEffect(home.loading) {
        if (home.loading && home.devices == null) {
            delay(4_000)
            slow = true
        }
    }
    val firstRead = faces == null && home.loading && !slow && !unanswered
    if (controlMetrics().car) {
        CarHouse(session, faces, byId, watch, refresh, extras, firstRead)
    } else {
        PhoneHouse(session, faces, byId, watch, refresh, extras, onDismiss, firstRead)
    }
}

private fun LazyItemScope.placement(): Modifier = listPlacement()

private fun LazyGridItemScope.placement(): Modifier =
    if (Motion.reduced) Modifier else Modifier.animateItem(
        fadeInSpec = Motion.enterTween(180),
        placementSpec = Motion.glideOffset,
        fadeOutSpec = Motion.exitTween(120),
    )

@Composable
private fun PhoneHouse(
    session: HelmSession,
    faces: List<DeviceFace>?,
    byId: Map<String, HomeDevice>,
    watch: ToggleWatch,
    refresh: () -> Unit,
    extras: Boolean,
    onDismiss: () -> Unit,
    firstRead: Boolean,
) {
    val home = session.home
    val rooms = faces?.let(::roomGroups).orEmpty()
    LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(bottom = 16.dp)) {
        item(key = "status", contentType = "status") { HouseStatus(home, faces, refresh) }
        item(key = "notice", contentType = "notice") { HouseNotice(home, faces, watch, refresh) }
        when {
            faces == null && firstRead -> item(key = "skeleton", contentType = "skeleton") { DeviceSkeleton() }
            faces == null -> item(key = "unread", contentType = "notice") { HouseUnread(home, refresh) }
            faces.isEmpty() -> item(key = "empty", contentType = "notice") {
                StatusNote(
                    tr("No home bridge on this helm"),
                    detail = tr("Devices appear here once the helm is connected to the house bridge."),
                    glyph = Glyph.Home,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 6.dp),
                )
            }
            else -> rooms.forEach { group ->
                item(key = "room:${group.room}", contentType = "room") {
                    val lit = group.faces.count { it.lit }
                    RoomLabel(group.room, Modifier.then(placement()), trailing = if (lit > 0) "$lit ${tr("on")}" else null)
                }
                items(group.faces, key = { "dev:${it.id}" }, contentType = { "device" }) { face ->
                    DeviceRow(face, byId[face.id], home, watch, Modifier.then(placement()))
                }
            }
        }
        if (extras) {
            item(key = "climate", contentType = "climate") { AirConditionerControls(home.airConditioner) }
            item(key = "tv", contentType = "tv") { TelevisionControls(home.television) }
            item(key = "ir", contentType = "ir") { InfraredSection(home.infrared) }
            item(key = "insights", contentType = "insights") {
                Box(Modifier.padding(top = 12.dp)) {
                    SheetRow(
                        title = if (session.insightsBusy) tr("reading the week…") else tr("insights"),
                        sub = tr("Usage, active time and routines from this week"),
                        glyph = { StrokeIcon(Glyph.Sensor, Palette.TextFaint, 15.dp) },
                    ) {
                        if (!session.insightsBusy) session.homeInsights { onDismiss() }
                    }
                }
            }
            item(key = "activity", contentType = "room") { RoomLabel("activity") }
            if (home.events.isEmpty()) {
                item(key = "activity-empty", contentType = "notice") {
                    Text(
                        tr("listening for home activity…"),
                        color = Palette.TextGhost,
                        fontSize = 12.sp,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    )
                }
            }
            // Keyed by row id (always unique), not the logical event key —
            // a transient key duplicate must degrade, never crash the sheet.
            items(home.events.size, key = { "ev:${home.events[it].id}" }, contentType = { "event" }) { index ->
                ActivityRow(home.events[index], home, Modifier.then(placement()))
            }
        }
    }
}

// ---------------------------------------------------------------- header

/** One line instead of two titles: is the house live, how big, how much is on. */
@Composable
private fun HouseStatus(home: HomeState, faces: List<DeviceFace>?, refresh: () -> Unit) {
    val metrics = controlMetrics()
    val summary = faces?.let(::houseSummary)
    val lan = home.lan
    val (words, dot) = when {
        home.loading && faces == null -> tr("reading the house…") to Palette.TextGhost
        home.loading -> tr("updating…") to Palette.Accent
        summary == null -> tr("no answer yet") to Palette.Warn
        summary.devices == 0 -> tr("no devices") to Palette.TextGhost
        lan?.rekeyNeeded == true -> tr("re-key needed") to Palette.Warn
        lan?.state == "down" || summary.unreachable -> tr("can't reach the house") to Palette.Warn
        home.stale -> tr("last saved snapshot") to Palette.Warn
        lan?.state == "degraded" -> "${tr("partly live")} · ${summary.reachable}/${summary.devices}" to Palette.Warn
        else -> buildString {
            append(tr("live")).append(" · ").append(summary.devices).append(' ').append(tr("devices"))
            if (summary.on > 0) append(" · ").append(summary.on).append(' ').append(tr("on"))
        } to Palette.Accent
    }
    Row(
        Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val ink by animateColorAsState(dot, Motion.specOrSnap(Motion.snapColor), label = "houseDot")
        Box(
            Modifier.size(if (metrics.car) 10.dp else 7.dp)
                // The one breathing thing on the sheet, and only while a read is in flight.
                .glyphPulse(home.loading && !metrics.car)
                .drawBehind { drawCircle(ink) },
        )
        Spacer(Modifier.width(10.dp))
        Box(Modifier.weight(1f).heightIn(min = if (metrics.car) 44.dp else 48.dp), contentAlignment = Alignment.CenterStart) {
            StateLine(
                words,
                color = Palette.TextDim,
                size = if (metrics.car) 17.sp else 13.sp,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
        // The car refreshes on its own and has no height to spare; the phone gets a quiet glyph key.
        if (!metrics.car) HouseKey(
            label = null,
            glyph = Glyph.Refresh,
            quiet = true,
            busy = home.loading,
            description = tr("Refresh the house"),
            onClick = refresh,
            modifier = Modifier.width(48.dp),
        )
    }
}

/** "GET /api/tuya/devices → 502" reads as a machine; say what it means and keep the code. */
private fun friendlyError(raw: String): String {
    val code = Regex("→ (\\d{3})").find(raw)?.groupValues?.get(1)
    return when {
        code != null && code.startsWith("5") -> tr("The home bridge didn't answer") + " ($code)"
        code == "401" || code == "403" -> tr("The helm refused the request") + " ($code)"
        else -> raw
    }
}

private fun lastLive(home: HomeState): String? =
    (home.lan?.lastOkAt ?: home.observedAt.takeIf { it > 0 })?.let { ago(it / 1000, nowMs()) }
        ?.takeIf { it.isNotEmpty() && it != "now" }
        ?.let { tr("Last live reading") + " " + it + " " + tr("ago") + ". " + tr("Rows show what each device last reported.") }

/** The house has not produced a device list: say why, keep retrying, never fall back to grey bars. */
@Composable
private fun HouseUnread(home: HomeState, refresh: () -> Unit) {
    val waiting = home.loading
    StatusNote(
        if (waiting) tr("Still waiting for the house…") else tr("The house hasn't answered"),
        detail = if (waiting) tr("The home bridge is slow to answer. Tiller keeps asking; nothing is sent to any device.")
            else home.error?.let(::friendlyError) ?: tr("Tiller asks the helm's home bridge when this sheet opens."),
        tone = if (waiting) NoteTone.Quiet else NoteTone.Attention,
        glyph = Glyph.Home,
        action = if (waiting) null else tr("Retry"), onAction = refresh,
        modifier = Modifier.padding(horizontal = 4.dp, vertical = 6.dp),
    )
}

/** Whether [HouseNotice] has anything to say — the car grid adds no empty row for it. */
private fun hasHouseNotice(home: HomeState, faces: List<DeviceFace>?, watch: ToggleWatch): Boolean {
    if (faces == null) return false
    val lan = home.lan
    return lan?.rekeyNeeded == true || lan?.state == "down" || lan?.state == "degraded" ||
        houseSummary(faces).unreachable || home.error?.takeUnless { watch.owns(it) } != null ||
        (home.stale && faces.isNotEmpty())
}

/**
 * One banner for the house (contract rule 5): a rejected key, a hub that is down, a part of the
 * house that is silent, a failed read or an old snapshot — instead of the same sentence on every row.
 */
@Composable
private fun HouseNotice(home: HomeState, faces: List<DeviceFace>?, watch: ToggleWatch, refresh: () -> Unit) {
    if (faces == null) {
        Spacer(Modifier.height(4.dp))
        return
    }
    val summary = houseSummary(faces)
    val lan = home.lan
    val error = home.error?.takeUnless { watch.owns(it) }
    val padding = Modifier.padding(horizontal = 4.dp, vertical = 6.dp)
    when {
        lan?.rekeyNeeded == true -> StatusNote(
            tr("Smart Life devices were re-paired — re-key needed"),
            detail = listOfNotNull(
                tr("Tiller can't read or switch them until it has the new local keys."),
                lastLive(home),
            ).joinToString(" "),
            tone = NoteTone.Attention,
            action = tr("Retry"), onAction = refresh,
            modifier = padding,
        )
        lan?.state == "down" || summary.unreachable -> StatusNote(
            lan?.reasonText ?: tr("The house isn't answering"),
            detail = lastLive(home) ?: tr("Switches come back when the bridge reaches the devices again."),
            tone = NoteTone.Attention,
            action = tr("Retry"), onAction = refresh,
            modifier = padding,
        )
        error != null -> StatusNote(
            friendlyError(error),
            tone = NoteTone.Failed,
            action = tr("Retry"), onAction = refresh,
            modifier = padding,
        )
        lan?.state == "degraded" -> StatusNote(
            lan.reasonText ?: tr("Part of the house isn't answering"),
            detail = tr("The rows say which devices are live."),
            glyph = Glyph.Home,
            modifier = padding,
        )
        home.stale && faces.isNotEmpty() -> StatusNote(
            tr("Showing the last saved snapshot"),
            detail = tr("Live status replaces it as soon as the bridge answers."),
            glyph = Glyph.Home,
            action = tr("Retry"), onAction = refresh,
            modifier = padding,
        )
        else -> Spacer(Modifier.height(4.dp))
    }
}

// ------------------------------------------------------------------ rows

private fun FaceTone.ink(): Color = when (this) {
    FaceTone.Lit -> Palette.Accent
    FaceTone.Ghost -> Palette.Edge
    FaceTone.Failed -> Palette.Bad
    FaceTone.Attention -> Palette.Warn
    FaceTone.Quiet -> Palette.TextFaint
}

private fun failureWords(failure: ToggleWatch.Failure): String =
    tr("didn't switch") + " · " + tr(if (failure.stillOn) "still on" else "still off")

/**
 * One device. A single switch makes the whole row the switch; gangs get their own keys under the
 * name; a Wi-Fi curtain gets open / stop / close; a scene a run key; sensors and offline devices
 * get words only.
 */
@Composable
private fun DeviceRow(face: DeviceFace, device: HomeDevice?, home: HomeState, watch: ToggleWatch, modifier: Modifier = Modifier) {
    val metrics = controlMetrics()
    val haptics = LocalHapticFeedback.current
    val failure = watch.failures[face.id]
    LaunchedEffect(failure?.atMs) {
        val shown = failure ?: return@LaunchedEffect
        delay(6_000)
        watch.clear(face.id, shown.atMs)
    }
    val control = face.control
    val switch = control as? DeviceControl.Switch
    val live = face.reach != Reach.Offline && device != null
    val words = failure?.let(::failureWords) ?: face.state
    val wordsInk = when {
        failure != null -> Palette.Bad
        face.tone == FaceTone.Ghost -> Palette.TextGhost
        else -> Palette.TextFaint
    }
    val glyphInk by animateColorAsState(face.tone.ink(), Motion.specOrSnap(Motion.snapColor), label = "deviceGlyph")
    Column(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(metrics.corner))
            .then(
                if (switch != null && device != null) {
                    // The whole row is the switch — not just the little track.
                    Modifier.pressable(scaleTo = 0.985f, enabled = live && !switch.busy, haptic = false) {
                        haptics.performHapticFeedback(if (switch.on) HapticFeedbackType.ToggleOff else HapticFeedbackType.ToggleOn)
                        watch.tap(device, switch.code)
                    }.semantics {
                        role = Role.Switch
                        contentDescription = face.name
                        stateDescription = words
                        toggleableState = ToggleableState(switch.on)
                    }
                } else {
                    Modifier.semantics(mergeDescendants = true) {}
                },
            )
            .heightIn(min = metrics.rowMinHeight)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.width(metrics.gutter)) { StrokeIcon(face.glyph, glyphInk, metrics.glyph) }
            Column(Modifier.weight(1f)) {
                Text(
                    face.name,
                    color = if (face.reach == Reach.Offline) Palette.TextDim else Palette.Text,
                    fontFamily = Fonts.sans(),
                    fontSize = metrics.nameSize,
                    lineHeight = metrics.nameSize * 1.3f,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                StateLine(
                    words,
                    color = wordsInk,
                    size = metrics.stateSize,
                    modifier = if (failure != null) Modifier.semantics { liveRegion = LiveRegionMode.Polite } else Modifier,
                )
                val note = face.was ?: face.insight
                if (note != null && failure == null) {
                    Text(
                        note,
                        color = Palette.TextGhost,
                        fontFamily = Fonts.sans(),
                        fontSize = 11.5.sp,
                        lineHeight = 15.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            when (control) {
                is DeviceControl.Switch -> ToggleSwitch(
                    checked = control.on,
                    enabled = live,
                    busy = control.busy,
                    width = metrics.switchWidth,
                    height = metrics.switchHeight,
                    modifier = Modifier.padding(start = 10.dp).shake(failure?.atMs ?: 0L),
                )
                is DeviceControl.Scene -> if (device != null) HouseKey(
                    label = tr("run"),
                    glyph = Glyph.Scene,
                    busy = control.busy,
                    enabled = live,
                    description = "${face.name} ${tr("run")}",
                    onClick = { home.scene(device) },
                    modifier = Modifier.padding(start = 10.dp),
                )
                else -> Unit
            }
        }
        if (control is DeviceControl.Gangs && device != null) {
            Row(
                Modifier.fillMaxWidth().padding(start = metrics.gutter, top = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                control.gangs.forEach { gang ->
                    HouseKey(
                        label = gang.label,
                        dot = true,
                        lit = gang.on,
                        busy = gang.busy,
                        enabled = live && !control.gangs.any { it.busy },
                        role = Role.Switch,
                        haptic = false,
                        description = "${face.name} ${gang.label}",
                        state = tr(if (gang.on) "on" else "off"),
                        modifier = Modifier.weight(1f).shake(if (failure?.code == gang.code) failure.atMs else 0L),
                        onClick = {
                            haptics.performHapticFeedback(if (gang.on) HapticFeedbackType.ToggleOff else HapticFeedbackType.ToggleOn)
                            watch.tap(device, gang.code)
                        },
                    )
                }
            }
        }
        if (control is DeviceControl.Curtain && device != null) {
            CurtainKeys(face, device, home, control, Modifier.padding(start = metrics.gutter, top = 8.dp))
        }
    }
}

/** Open / stop / close, words and glyphs, the pressed one spinning while the command is out. */
@Composable
private fun CurtainKeys(
    face: DeviceFace,
    device: HomeDevice,
    home: HomeState,
    control: DeviceControl.Curtain,
    modifier: Modifier = Modifier,
    /** On a car tile: glyph-only keys on a brighter surface (the words do not fit three across). */
    onTile: Boolean = false,
) {
    var last by remember(face.id) { mutableStateOf<String?>(null) }
    val busy = control.busy
    Row(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf(
            Triple("open", Glyph.ArrowUp, "Open"),
            Triple("stop", Glyph.Stop, "Stop"),
            Triple("close", Glyph.ArrowDown, "Close"),
        ).filter { it.first in control.actions }.forEach { (action, glyph, words) ->
            HouseKey(
                label = if (onTile) null else tr(words),
                glyph = glyph,
                raised = onTile,
                busy = busy && last == action,
                enabled = face.reach != Reach.Offline && !busy,
                description = "${face.name} ${tr(words)}",
                modifier = Modifier.weight(1f),
                onClick = {
                    last = action
                    home.curtain(device, action)
                },
            )
        }
    }
}

// ------------------------------------------------------------- skeleton

/** Placeholders in the shape of device rows — one shared sweep, still in the car and when reduced. */
@Composable
private fun DeviceSkeleton(rows: Int = 6) {
    val metrics = controlMetrics()
    val widths = listOf(.52f, .38f, .62f, .44f, .56f, .34f)
    val body: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth().semantics { contentDescription = tr("Reading devices") }) {
            Box(Modifier.padding(start = 12.dp, top = 18.dp, bottom = 10.dp).size(96.dp, 10.dp).skeleton(3.dp))
            repeat(rows) { index ->
                Row(
                    Modifier.fillMaxWidth().heightIn(min = metrics.rowMinHeight).padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.width(metrics.gutter)) { Box(Modifier.size(metrics.glyph).skeleton(metrics.glyph / 2)) }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Box(Modifier.fillMaxWidth(widths[index % widths.size]).height(12.dp).skeleton(4.dp))
                        Box(Modifier.fillMaxWidth(.22f).height(9.dp).skeleton(4.dp))
                    }
                    Box(Modifier.size(metrics.switchWidth, metrics.switchHeight).skeleton(metrics.switchHeight / 2))
                }
            }
        }
    }
    if (metrics.car) body() else SkeletonGroup(body)
}

// -------------------------------------------------------------- activity

/** "kitchen on" for a gang report, "on"/"off" for a single switch, the raw pair otherwise. */
private fun eventWords(event: HomeEvent, home: HomeState): Pair<String, Boolean> {
    val value = event.value.lowercase()
    if (isPowerSwitchCode(event.code) && (value == "true" || value == "false")) {
        val device = home.devices?.firstOrNull { it.id == event.deviceId }
        val state = tr(if (value == "true") "on" else "off")
        val gang = device?.takeIf { home.switchCodes(it).size > 1 }?.let { home.switchLabel(it, event.code) }
        return (if (gang != null) "$gang $state" else state) to false
    }
    return "${event.code} = ${event.value}" to true
}

@Composable
private fun ActivityRow(event: HomeEvent, home: HomeState, modifier: Modifier = Modifier) {
    val (words, machine) = eventWords(event, home)
    Row(
        modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Text(
            ago(event.ts / 1000, nowMs()),
            color = Palette.TextGhost,
            fontSize = 11.sp,
            lineHeight = 18.sp,
            fontFamily = Fonts.mono(),
            modifier = Modifier.width(44.dp),
        )
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    event.name,
                    color = Palette.TextDim,
                    fontSize = 13.5.sp,
                    lineHeight = 18.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                when {
                    event.physical == true -> EventMark(tr("by hand"), lit = true)
                    event.kind == "command" -> EventMark(tr("from the app"), lit = false)
                }
            }
            Text(
                words,
                color = Palette.TextFaint,
                fontSize = if (machine) 11.5.sp else 12.5.sp,
                fontFamily = if (machine) Fonts.mono() else Fonts.sans(),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun EventMark(words: String, lit: Boolean) {
    Spacer(Modifier.width(8.dp))
    Text(
        words,
        color = if (lit) Palette.Accent else Palette.TextGhost,
        fontSize = 11.sp,
        fontFamily = Fonts.sans(),
        modifier = Modifier
            .clip(RoundedCornerShape(5.dp))
            .drawBehind { if (lit) drawRect(Palette.LiveWash) }
            .padding(horizontal = 6.dp, vertical = 1.dp),
    )
}

// ------------------------------------------------------------------- car

/**
 * The car display: one glance should show the house, every target thumb-sized. A grid of tiles —
 * a multi-gang switch becomes one tile per gang — then climate, TV and remotes at full width.
 * No activity feed and nothing that loops (driving: no animated elements).
 */
@Composable
private fun CarHouse(
    session: HelmSession,
    faces: List<DeviceFace>?,
    byId: Map<String, HomeDevice>,
    watch: ToggleWatch,
    refresh: () -> Unit,
    extras: Boolean,
    firstRead: Boolean,
) {
    val home = session.home
    val rooms = faces?.let(::roomGroups).orEmpty()
    val full: (androidx.compose.foundation.lazy.grid.LazyGridItemSpanScope) -> GridItemSpan = { GridItemSpan(it.maxLineSpan) }
    LazyVerticalGrid(
        columns = GridCells.Adaptive(minSize = 220.dp),
        modifier = Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = 24.dp),
        horizontalArrangement = Arrangement.spacedBy(CarGap),
        verticalArrangement = Arrangement.spacedBy(CarGap),
    ) {
        item(key = "status", span = full) { HouseStatus(home, faces, refresh) }
        if (hasHouseNotice(home, faces, watch)) item(key = "notice", span = full) { HouseNotice(home, faces, watch, refresh) }
        when {
            faces == null && firstRead -> items(6, key = { "skeleton:$it" }) { CarTileSkeleton() }
            faces == null -> item(key = "unread", span = full) { HouseUnread(home, refresh) }
            faces.isEmpty() -> item(key = "empty", span = full) {
                StatusNote(tr("No home bridge on this helm"), detail = tr("Devices appear here once the helm is connected to the house bridge."), glyph = Glyph.Home)
            }
            else -> rooms.forEach { group ->
                item(key = "room:${group.room}", span = full) { RoomLabel(group.room, Modifier.then(placement())) }
                group.faces.forEach { face ->
                    val device = byId[face.id]
                    when (val control = face.control) {
                        is DeviceControl.Gangs -> control.gangs.forEach { gang ->
                            item(key = "dev:${face.id}:${gang.code}") {
                                SwitchTile(face, device, watch, gang.code, gang.label, gang.on, gang.busy || control.gangs.any { it.busy }, Modifier.then(placement()))
                            }
                        }
                        is DeviceControl.Switch -> item(key = "dev:${face.id}") {
                            SwitchTile(face, device, watch, control.code, null, control.on, control.busy, Modifier.then(placement()))
                        }
                        else -> item(key = "dev:${face.id}") { InfoTile(face, device, home, Modifier.then(placement())) }
                    }
                }
            }
        }
        if (extras) {
            item(key = "climate", span = full) { AirConditionerControls(home.airConditioner) }
            item(key = "tv", span = full) { TelevisionControls(home.television) }
            item(key = "ir", span = full) { InfraredSection(home.infrared) }
        }
    }
}

/** A gang (or single switch) as a whole-tile toggle: glyph and switch on top, name and state below. */
@Composable
private fun SwitchTile(
    face: DeviceFace,
    device: HomeDevice?,
    watch: ToggleWatch,
    code: String,
    gang: String?,
    on: Boolean,
    busy: Boolean,
    modifier: Modifier = Modifier,
) {
    val metrics = controlMetrics()
    val haptics = LocalHapticFeedback.current
    val failure = watch.failures[face.id]?.takeIf { it.code == code }
    LaunchedEffect(failure?.atMs) {
        val shown = failure ?: return@LaunchedEffect
        delay(6_000)
        watch.clear(face.id, shown.atMs)
    }
    val live = face.reach != Reach.Offline && device != null
    val fill by animateFloatAsState(if (on && live) 1f else 0f, Motion.specOrSnap(Motion.snap), label = "tileFill")
    val words = failure?.let(::failureWords) ?: when {
        !live -> face.state
        busy -> tr(if (on) "turning on…" else "turning off…")
        else -> tr(if (on) "on" else "off")
    }
    Column(
        modifier
            .heightIn(min = 124.dp)
            .shake(failure?.atMs ?: 0L)
            .clip(RoundedCornerShape(metrics.corner))
            .pressable(scaleTo = 0.97f, enabled = live && !busy, haptic = false) {
                if (device != null) {
                    haptics.performHapticFeedback(if (on) HapticFeedbackType.ToggleOff else HapticFeedbackType.ToggleOn)
                    watch.tap(device, code)
                }
            }
            .drawBehind {
                drawRect(Palette.Surface)
                if (fill > 0.002f) drawRect(Palette.Accent.copy(alpha = 0.16f * fill))
            }
            .semantics {
                role = Role.Switch
                contentDescription = listOfNotNull(face.name, gang).joinToString(" ")
                stateDescription = words
                toggleableState = ToggleableState(on)
            }
            .padding(16.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            StrokeIcon(face.glyph, if (on && live) Palette.Accent else if (live) Palette.TextFaint else Palette.Edge, metrics.glyph)
            Spacer(Modifier.weight(1f))
            if (live) ToggleSwitch(on, enabled = true, busy = busy, width = 52.dp, height = 30.dp)
        }
        Spacer(Modifier.height(10.dp))
        Text(
            gang?.replaceFirstChar { it.uppercase() } ?: face.name,
            color = if (live) Palette.Text else Palette.TextDim,
            fontSize = metrics.nameSize,
            lineHeight = metrics.nameSize * 1.2f,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (gang != null) {
            Text(face.name, color = Palette.TextFaint, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        StateLine(
            words,
            color = if (failure != null) Palette.Bad else if (live) Palette.TextFaint else Palette.TextGhost,
            size = metrics.stateSize,
        )
    }
}

/** Sensors, curtains, scenes and unreachable devices on the car display. */
@Composable
private fun InfoTile(face: DeviceFace, device: HomeDevice?, home: HomeState, modifier: Modifier = Modifier) {
    val metrics = controlMetrics()
    Column(
        modifier
            .heightIn(min = 124.dp)
            .clip(RoundedCornerShape(metrics.corner))
            .drawBehind { drawRect(Palette.Surface) }
            .semantics(mergeDescendants = true) {}
            .padding(16.dp),
    ) {
        StrokeIcon(face.glyph, face.tone.ink(), metrics.glyph)
        Spacer(Modifier.height(10.dp))
        Text(
            face.name,
            color = if (face.reach == Reach.Offline) Palette.TextDim else Palette.Text,
            fontSize = metrics.nameSize,
            lineHeight = metrics.nameSize * 1.2f,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        StateLine(face.state, color = if (face.tone == FaceTone.Ghost) Palette.TextGhost else Palette.TextFaint, size = metrics.stateSize)
        val control = face.control
        if (device != null && control is DeviceControl.Curtain) {
            Spacer(Modifier.height(10.dp))
            CurtainKeys(face, device, home, control, onTile = true)
        }
        face.was?.let {
            Text(it, color = Palette.TextGhost, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (device != null && control is DeviceControl.Scene) {
            Spacer(Modifier.height(10.dp))
            HouseKey(tr("run"), glyph = Glyph.Scene, raised = true, busy = control.busy, enabled = face.reach != Reach.Offline, onClick = { home.scene(device) }, modifier = Modifier.fillMaxWidth())
        }
    }
}

@Composable
private fun CarTileSkeleton() {
    val metrics = controlMetrics()
    Column(
        Modifier.heightIn(min = 124.dp).clip(RoundedCornerShape(metrics.corner)).drawBehind { drawRect(Palette.Surface) }.padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.size(metrics.glyph).skeleton(metrics.glyph / 2))
        Box(Modifier.fillMaxWidth(.6f).height(16.dp).skeleton(5.dp))
        Box(Modifier.fillMaxWidth(.3f).height(12.dp).skeleton(5.dp))
    }
}
