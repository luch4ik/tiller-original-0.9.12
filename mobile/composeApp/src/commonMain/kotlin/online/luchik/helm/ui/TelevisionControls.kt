package online.luchik.helm.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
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
import kotlinx.serialization.json.JsonPrimitive
import online.luchik.helm.state.TelevisionState
import online.luchik.helm.state.TvControl
import online.luchik.helm.state.TvSnapshot

/** TV ids drawn as a remote (D-pad, transport); everything else the TV offers stays reachable as a key. */
private val dpadIds = setOf("up", "down", "left", "right", "select")
private val remoteRowIds = listOf("back", "home", "menu")
private val playbackIds = listOf("play", "pause", "stop")

/**
 * The Samsung TV over the LAN, read back from the set itself. Volume taps accumulate into one
 * command after a short pause (the TV state machine takes one command at a time).
 */
@Composable
fun TelevisionControls(state: TelevisionState) {
    val scope = rememberCoroutineScope()
    val tv = state.snapshot
    var target by remember { mutableStateOf<Int?>(null) }
    LaunchedEffect(target) {
        val wanted = target ?: return@LaunchedEffect
        delay(600)
        while (state.busy || state.loading) delay(100)
        val sent = state.snapshot?.volume != wanted && state.send("volume", JsonPrimitive(wanted))
        while (sent && state.busy) delay(100)
        if (target == wanted) target = null
    }
    Column(Modifier.fillMaxWidth()) {
        RoomLabel("television", trailing = if (tv != null) tr("read from the TV") else null)
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.spacedBy(if (controlMetrics().car) 16.dp else 12.dp),
        ) {
            val error = state.error
            when {
                tv == null && error != null -> StatusNote(
                    tr("TV not found"),
                    detail = tr("The local connection to the TV did not answer."),
                    tone = NoteTone.Failed,
                    action = tr("Find the TV"), actionBusy = state.loading,
                    onAction = { scope.launch { state.refresh() } },
                )
                tv == null -> ClimateSkeleton()
                else -> TvBody(state, tv, target, onTarget = { target = it })
            }
            if (tv != null && error != null) {
                StatusNote(
                    error,
                    tone = NoteTone.Failed,
                    action = tr("Refresh"), actionBusy = state.loading,
                    onAction = { scope.launch { state.refresh() } },
                )
            }
            CommandEcho(busy = state.busy, busyWords = tr("Sending one TV command…"), message = state.message)
        }
    }
}

private fun tvWords(tv: TvSnapshot): String = when (tv.power) {
    "unknown" -> tr("power unknown")
    else -> listOfNotNull(
        tr(tv.power),
        tv.volume?.let { "${tr("volume")} $it" },
        if (tv.muted == true) tr("muted") else null,
    ).joinToString(" · ")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TvBody(state: TelevisionState, tv: TvSnapshot, target: Int?, onTarget: (Int) -> Unit) {
    val metrics = controlMetrics()
    val enabled = tv.available && tv.isFresh() && state.error == null && !state.busy && !state.loading
    val byId = tv.commands.associateBy { it.id }
    val handled = mutableSetOf<String>()
    var pressed by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(state.busy) { if (!state.busy) pressed = null }
    fun send(id: String, value: JsonPrimitive? = null) {
        if (state.send(id, value)) pressed = id
    }
    val on = tv.power == "on"

    Row(Modifier.fillMaxWidth().heightIn(min = metrics.rowMinHeight), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.width(metrics.gutter)) { StrokeIcon(Glyph.Screen, if (on) Palette.Accent else Palette.TextFaint, metrics.glyph) }
        Column(Modifier.weight(1f)) {
            Text(tv.name, color = Palette.Text, fontSize = metrics.nameSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
            StateLine(tvWords(tv), size = metrics.stateSize)
        }
        val powerId = when {
            on && "power_off" in byId -> "power_off"
            !on && "power_on" in byId -> "power_on"
            else -> null
        }
        handled += listOf("power_off", "power_on")
        if (powerId != null) {
            HouseKey(
                label = null,
                glyph = Glyph.Power,
                lit = on,
                busy = pressed == powerId,
                enabled = enabled,
                description = tr(if (on) "Turn the TV off" else "Turn the TV on"),
                modifier = Modifier.width(metrics.keyHeight).padding(start = 0.dp),
                onClick = { send(powerId) },
            )
        }
    }
    tv.reason?.let {
        Text(it, color = Palette.TextFaint, fontSize = if (metrics.car) 14.sp else 12.sp, lineHeight = 16.sp)
    }

    byId["volume"]?.takeIf { it.valueType == "integer" }?.let { volume ->
        handled += "volume"
        val shown = target ?: tv.volume
        Stepper(
            value = shown?.toString() ?: "–",
            unitHint = if (target != null) tr("setting…") else tr("volume"),
            minusDescription = tr("Volume down"),
            plusDescription = tr("Volume up"),
            onMinus = { shown?.let { onTarget((it - 1).coerceAtLeast(volume.min)) } },
            onPlus = { shown?.let { onTarget((it + 1).coerceAtMost(volume.max)) } },
            minusEnabled = enabled && shown != null && shown > volume.min,
            plusEnabled = enabled && shown != null && shown < volume.max,
            pending = target != null,
            level = shown?.let { (it - volume.min).toFloat() / (volume.max - volume.min).coerceAtLeast(1) },
        )
    }
    byId["mute"]?.takeIf { it.valueType == "boolean" }?.let {
        handled += "mute"
        val muted = tv.muted
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            (if (muted == null) listOf(true, false) else listOf(!muted)).forEach { value ->
                HouseKey(
                    label = tr(if (value) "Mute" else "Unmute"),
                    glyph = if (value) Glyph.Mute else Glyph.Speaker,
                    lit = muted == true,
                    busy = pressed == "mute",
                    enabled = enabled,
                    modifier = Modifier.weight(1f),
                    onClick = { send("mute", JsonPrimitive(value)) },
                )
            }
        }
    }

    if (dpadIds.any { it in byId }) {
        handled += dpadIds
        ControlLine("remote") {
            DPad(byId, enabled, pressed) { send(it) }
        }
    }
    remoteRowIds.filter { it in byId }.takeIf { it.isNotEmpty() }?.let { ids ->
        handled += ids
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ids.forEach { id -> TvKey(byId.getValue(id), enabled, pressed, Modifier.weight(1f)) { send(id) } }
        }
    }
    playbackIds.filter { it in byId }.takeIf { it.isNotEmpty() }?.let { ids ->
        handled += ids
        ControlLine("playback") {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ids.forEach { id -> TvKey(byId.getValue(id), enabled, pressed, Modifier.weight(1f)) { send(id) } }
            }
        }
    }
    val rest = tv.commands.filter { it.id !in handled && it.valueType == null }
    if (rest.isNotEmpty()) {
        ControlLine("more") {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                rest.forEach { control -> TvKey(control, enabled, pressed, Modifier.widthIn(min = 96.dp)) { send(control.id) } }
            }
        }
    }
    if (tv.commands.isEmpty()) {
        StatusNote(tr("No TV controls available"), detail = tr("The TV answered but offered no commands."))
    }
}

private fun tvGlyph(id: String): Glyph? = when (id) {
    "play" -> Glyph.Play
    "pause" -> Glyph.Pause
    "stop" -> Glyph.Stop
    "home" -> Glyph.Home
    "menu" -> Glyph.Menu
    "back" -> Glyph.ChevronRight
    "source", "input" -> Glyph.Input
    else -> null
}

@Composable
private fun TvKey(control: TvControl, enabled: Boolean, pressed: String?, modifier: Modifier = Modifier, onClick: () -> Unit) {
    HouseKey(
        label = tr(control.label),
        glyph = tvGlyph(control.id),
        glyphRotation = if (control.id == "back") 180f else 0f,
        busy = pressed == control.id,
        enabled = enabled,
        description = "${tr("TV")} ${tr(control.label)}",
        modifier = modifier,
        onClick = onClick,
    )
}

/** Up / left / OK / right / down, as a remote's cross — every arm a full-size key. */
@Composable
private fun DPad(byId: Map<String, TvControl>, enabled: Boolean, pressed: String?, send: (String) -> Unit) {
    val metrics = controlMetrics()
    val side = if (metrics.car) 76.dp else 58.dp
    @Composable
    fun arm(id: String, glyph: Glyph?, rotation: Float = 0f, words: String? = null) {
        val control = byId[id]
        if (control == null) {
            Box(Modifier.width(side).heightIn(min = side))
            return
        }
        HouseKey(
            label = words,
            glyph = glyph,
            glyphRotation = rotation,
            busy = pressed == id,
            enabled = enabled,
            description = "${tr("TV")} ${tr(control.label)}",
            height = side,
            modifier = Modifier.width(side),
            onClick = { send(id) },
        )
    }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        arm("up", Glyph.ChevronRight, rotation = -90f)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            arm("left", Glyph.ChevronRight, rotation = 180f)
            arm("select", null, words = tr("OK"))
            arm("right", Glyph.ChevronRight)
        }
        arm("down", Glyph.ChevronRight, rotation = 90f)
    }
}
