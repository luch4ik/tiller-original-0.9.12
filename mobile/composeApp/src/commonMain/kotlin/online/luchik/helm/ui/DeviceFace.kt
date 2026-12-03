package online.luchik.helm.ui

import androidx.compose.runtime.mutableStateMapOf
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import online.luchik.helm.state.HomeDevice
import online.luchik.helm.state.HomeState
import online.luchik.helm.state.ago
import online.luchik.helm.state.nowMs

/**
 * What a device row shows, decided in one place: the state words, how loud they are, and which
 * control (if any) is offered. Pure over [HomeDevice] + [HomeState]'s rules — the data and its
 * commands stay in `state/Home.kt`; this only keeps the screen honest:
 *
 * - an offline or unreadable device never offers a switch, so an unreachable house cannot read as
 *   a dark one;
 * - a stale snapshot keeps its controls but says "last known";
 * - a command in flight says "turning on…" while the control already shows the asked-for state.
 */
internal enum class Reach {
    Live,
    /** Live device, but the snapshot or reading is older than its freshness bound. */
    Stale,
    /** The path to the device works and the device does not answer (v2 `availability: offline`). */
    Offline,
    /** The path is broken (hub, gateway, rejected key): Tiller cannot tell (v2 `availability: unknown`). */
    Unknown,
}

/** Ink for the state words and the glyph. */
internal enum class FaceTone { Lit, Quiet, Ghost, Attention, Failed }

/** One gang of a multi-gang switch, named the way the house names it (kitchen, living, bath…). */
internal data class Gang(val code: String, val label: String, val on: Boolean, val busy: Boolean)

internal sealed interface DeviceControl {
    data class Switch(val code: String, val on: Boolean, val busy: Boolean) : DeviceControl
    data class Gangs(val gangs: List<Gang>) : DeviceControl
    data class Curtain(val busy: Boolean, val actions: List<String> = listOf("open", "stop", "close")) : DeviceControl
    data class Scene(val busy: Boolean) : DeviceControl
    data object None : DeviceControl
}

internal data class DeviceFace(
    val id: String,
    val name: String,
    val glyph: Glyph,
    val room: String,
    val reach: Reach,
    val state: String,
    val tone: FaceTone,
    val control: DeviceControl,
    /** Any gang on: the glyph is lit. */
    val lit: Boolean,
    /** "often around now · 14 starts this week" — phone rows only. */
    val insight: String?,
    /** What the last live reading said, for rows that are not live now ("was on: Laundry, Bathroom"). */
    val was: String? = null,
)

internal fun deviceGlyph(device: HomeDevice, home: HomeState): Glyph {
    val name = device.name.lowercase()
    val cat = device.category
    return when {
        home.isScene(device) -> Glyph.Scene
        home.isWifiCurtain(device) || "curtain" in name -> Glyph.Curtain
        home.isSensor(device) -> Glyph.Sensor
        "tv" in name || "screen" in name -> Glyph.Screen
        "audio" in name || "speaker" in name || "sound" in name -> Glyph.Speaker
        "air" in name || " ac" in name || name.startsWith("ac") -> Glyph.Flake
        cat?.startsWith("infrared") == true || cat == "wnykq" || cat == "wg2" ||
            "ir" in name.split(' ') || "hub" in name || "gateway" in name || name.trim() == "home" -> Glyph.Plug
        else -> Glyph.Bulb // lights are the house's default furniture
    }
}

/**
 * The room a device belongs to, read from its own and its gangs' names until the helm reports
 * rooms. Kitchen and living room share the main light's two gangs, so they are one zone.
 */
internal fun roomOf(device: HomeDevice, home: HomeState): String {
    if (home.isSensor(device)) return "sensors"
    if (home.isScene(device)) return "scenes"
    val words = buildList {
        add(device.name.lowercase())
        home.switchCodes(device).forEach { add(home.switchLabel(device, it).lowercase()) }
    }
    fun has(vararg keys: String) = keys.any { key -> words.any { key in it } }
    return when {
        has("kitchen", "living", "lounge", "salon", "main light") -> "kitchen & living"
        has("bed") -> "bedroom"
        has("bath", "laundry", "shower", "toilet") -> "bathroom & laundry"
        has("outside", "outdoor", "parking", "garden", "yard", "porch", "balcony", "garage") -> "outside"
        has("curtain", "blind", "shutter") -> "curtains"
        else -> "other"
    }
}

private fun number(device: HomeDevice, key: String): Int? =
    (device.status[key] as? JsonPrimitive)?.content?.toDoubleOrNull()?.toInt()

private fun curtainWords(device: HomeDevice): String {
    val bits = mutableListOf<String>()
    (number(device, "percent_state") ?: number(device, "percent_control"))?.let { bits += "$it% ${tr("open")}" }
    when ((device.status["control"] as? JsonPrimitive)?.takeIf { it.isString }?.content) {
        "open" -> bits += tr("opening")
        "close" -> bits += tr("closing")
        "stop" -> bits += tr("stopped")
    }
    // The Kitchen curtain is a relay pair on a motor (contract v2: switch_1 closes, switch_2 opens).
    if (bits.isEmpty() && device.kind == "curtain") {
        val closing = (device.status["switch_1"] as? JsonPrimitive)?.booleanOrNull
        val opening = (device.status["switch_2"] as? JsonPrimitive)?.booleanOrNull
        when {
            opening == true -> bits += tr("opening")
            closing == true -> bits += tr("closing")
            opening == false || closing == false -> bits += tr("stopped")
        }
    }
    return bits.joinToString(" · ").ifEmpty { tr("curtain") }
}

/** Short words for a v2 reason code — rows use these when the house banner already says the sentence. */
internal fun reasonWords(reason: String?, availability: String?): String = when (reason) {
    "key_rejected" -> tr("needs re-key")
    "hub_unreachable" -> tr("hub unreachable")
    "gateway_unreachable" -> tr("gateway not answering")
    "device_offline" -> tr("not answering")
    "not_found" -> tr("not on the home network")
    "feed_down" -> tr("sensor feed down")
    "config_missing" -> tr("not set up yet")
    "no_lan_route" -> tr("no local control")
    "stale" -> tr("not reported lately")
    // A one-client Wi-Fi device refused a second LAN connection; the key is fine and it clears next read.
    "busy" -> tr("busy · another app holds it")
    else -> if (availability == "unknown") tr("state unknown") else tr("offline")
}

/** Reasons a house-level banner covers, so N rows need not repeat the same sentence (contract rule 5). */
internal fun houseCovers(reason: String?, home: HomeState): Boolean {
    val lan = home.lan ?: return false
    return (lan.rekeyNeeded && reason == "key_rejected") ||
        (lan.state == "down" && reason in setOf("hub_unreachable", "gateway_unreachable", "key_rejected"))
}

private fun agoWords(atMs: Long?): String? =
    atMs?.takeIf { it > 0 }?.let { ago(it / 1000, nowMs()) }?.takeIf { it.isNotEmpty() }?.let {
        if (it == "now") tr("just now") else "$it ${tr("ago")}"
    }

private fun sensorWords(device: HomeDevice, status: kotlinx.serialization.json.JsonObject): String {
    val bits = mutableListOf<String>()
    (status["doorcontact_state"] as? JsonPrimitive)?.booleanOrNull?.let { bits += tr(if (it) "open" else "closed") }
    (status["pir"] as? JsonPrimitive)?.let { p ->
        val motion = p.booleanOrNull ?: when (p.content.lowercase()) { "pir", "true", "1" -> true; "none", "false", "0" -> false; else -> null }
        motion?.let { bits += tr(if (it) "motion" else "still") }
    }
    (status["battery_percentage"] as? JsonPrimitive)?.content?.toDoubleOrNull()?.toInt()?.let { bits += "${tr("battery")} $it%" }
    if ((status["temper_alarm"] as? JsonPrimitive)?.booleanOrNull == true) bits += tr("tamper")
    return bits.joinToString(" · ").ifEmpty { tr(if (device.kind == "motion_sensor") "motion sensor" else "sensor") }
}

/** Render by `kind` (contract v2): gang names from `gangs`, actuators only when `controllable`. */
private fun faceV2(device: HomeDevice, home: HomeState, insight: String?): DeviceFace {
    val kind = device.kind
    val glyph = when (kind) {
        "switch" -> Glyph.Bulb
        "curtain" -> Glyph.Curtain
        "door_sensor", "motion_sensor" -> Glyph.Sensor
        "scene_button" -> Glyph.Scene
        "gateway" -> Glyph.Plug
        else -> deviceGlyph(device, home)
    }
    val gangs = device.gangs.ifEmpty {
        device.controls.filter { it.type == "bool" }.map { online.luchik.helm.state.GangName(it.code, it.label ?: it.code) }
    }
    val room = when (kind) {
        "door_sensor", "motion_sensor" -> "sensors"
        "scene_button" -> "scenes"
        "gateway" -> "hub"
        else -> {
            val words = listOf(device.name.lowercase()) + gangs.map { it.name.lowercase() }
            fun has(vararg keys: String) = keys.any { key -> words.any { key in it } }
            when {
                kind == "curtain" && has("kitchen", "living") -> "kitchen & living"
                kind == "curtain" -> "curtains"
                has("kitchen", "living", "lounge", "salon", "main light") -> "kitchen & living"
                has("bed") -> "bedroom"
                has("bath", "laundry", "shower", "toilet") -> "bathroom & laundry"
                has("outside", "outdoor", "parking", "garden", "yard", "porch", "balcony", "garage") -> "outside"
                else -> "other"
            }
        }
    }
    fun face(state: String, tone: FaceTone, control: DeviceControl, reach: Reach, lit: Boolean = false, was: String? = null) =
        DeviceFace(device.id, device.name, glyph, room, reach, state, tone, control, lit, insight, was)

    if (!device.online) {
        val reach = if (device.availability == "offline") Reach.Offline else Reach.Unknown
        val seenAgo = agoWords(device.lastKnown?.at ?: device.lastSeenAt)
        // When the house banner already says why (a rejected key, a hub that is down), a row only
        // needs its own fact: when it was last heard from.
        val covered = houseCovers(device.reason, home)
        val words = when {
            covered && seenAgo != null -> "${tr("last seen")} $seenAgo"
            covered -> reasonWords(device.reason, device.availability)
            else -> device.reasonText ?: reasonWords(device.reason, device.availability)
        }
        val seen = if (covered) "" else seenAgo?.let { " · ${tr("last seen")} $it" }.orEmpty()
        val was = device.lastKnown?.status?.let { last ->
            if (kind == "switch" && gangs.isNotEmpty()) {
                val on = gangs.filter { (last[it.code] as? JsonPrimitive)?.booleanOrNull == true }
                when {
                    on.isEmpty() -> tr("was off")
                    gangs.size == 1 -> tr("was on")
                    else -> tr("was on") + ": " + on.joinToString(", ") { it.name }
                }
            } else if (kind == "door_sensor" || kind == "motion_sensor") {
                tr("was") + " " + sensorWords(device, last)
            } else null
        }
        return face(words + seen, FaceTone.Ghost, DeviceControl.None, reach, was = was)
    }
    val reach = if (home.stale || device.stale) Reach.Stale else Reach.Live
    val lastKnown = if (reach == Reach.Stale) " · ${tr("last known")}" else ""
    val busy = home.isBusy(device)
    val canAct = device.controllable != false
    return when (kind) {
        "door_sensor", "motion_sensor" -> face(sensorWords(device, device.status) + lastKnown, FaceTone.Quiet, DeviceControl.None, reach)
        "curtain" -> {
            val enum = device.controls.firstOrNull { it.code == "control" && it.type == "enum" }
            val actions = enum?.values?.filter { it in setOf("open", "stop", "close") }?.ifEmpty { null } ?: listOf("open", "stop", "close")
            face(
                if (busy) tr("sending…") else curtainWords(device) + lastKnown, FaceTone.Quiet,
                if (canAct && enum != null) DeviceControl.Curtain(busy, actions) else DeviceControl.None, reach,
            )
        }
        "switch" -> {
            val faces = gangs.map { Gang(it.code, it.name, home.switchOn(device, it.code), home.isBusy(device, it.code)) }
            val onGangs = faces.filter { it.on }
            val control = when {
                !canAct || faces.isEmpty() -> DeviceControl.None
                faces.size == 1 -> faces.single().let { DeviceControl.Switch(it.code, it.on, busy) }
                else -> DeviceControl.Gangs(faces)
            }
            val words = when {
                busy && faces.size == 1 -> tr(if (faces.single().on) "turning on…" else "turning off…")
                busy -> tr("switching…")
                faces.isEmpty() -> device.power?.let { tr(it) } ?: tr("no reading")
                onGangs.isEmpty() -> tr("off") + lastKnown
                onGangs.size == faces.size -> tr(if (faces.size == 1) "on" else "all on") + lastKnown
                else -> onGangs.joinToString(", ") { it.label } + " " + tr("on") + lastKnown
            }
            face(words, if (onGangs.isEmpty()) FaceTone.Quiet else FaceTone.Lit, control, reach, lit = onGangs.isNotEmpty())
        }
        "scene_button" -> face(tr("scene"), FaceTone.Quiet, DeviceControl.None, reach)
        else -> face(device.reasonText ?: device.power?.let { tr(it) } ?: tr("no reading"), FaceTone.Ghost, DeviceControl.None, reach)
    }
}

/** Rows the device list shows: IR remotes have their own section; the hub speaks through the banner. */
internal fun listsAsDevice(device: HomeDevice): Boolean = device.kind != "ir_remote" && device.kind != "gateway"

internal fun deviceFace(device: HomeDevice, home: HomeState): DeviceFace {
    val insightEarly = listOfNotNull(
        if (device.timeCount >= 2) tr("often around now") else null,
        if (device.usageCount > 0) "${device.usageCount} ${tr("starts this week")}" else null,
        if (device.activeSeconds >= 3600) "${(device.activeSeconds / 3600).toInt()}h ${tr("active")}" else null,
    ).joinToString(" · ").ifEmpty { null }
    if (device.kind != null) return faceV2(device, home, insightEarly)
    val glyph = deviceGlyph(device, home)
    val room = roomOf(device, home)
    val insight = insightEarly
    fun face(state: String, tone: FaceTone, control: DeviceControl, lit: Boolean = false, reach: Reach = Reach.Live) =
        DeviceFace(device.id, device.name, glyph, room, reach, state, tone, control, lit, insight)

    if (!device.online) return face(tr("offline"), FaceTone.Ghost, DeviceControl.None, reach = Reach.Offline)
    val reach = if (home.stale) Reach.Stale else Reach.Live
    val lastKnown = if (reach == Reach.Stale) " · ${tr("last known")}" else ""
    val busy = home.isBusy(device)

    if (home.isSensor(device)) {
        val words = home.sensorSummary(device)
        return face(words, if (words == "no reading") FaceTone.Ghost else FaceTone.Quiet, DeviceControl.None, reach = reach)
    }
    if (home.isWifiCurtain(device)) {
        return face(if (busy) tr("sending…") else curtainWords(device) + lastKnown, FaceTone.Quiet, DeviceControl.Curtain(busy), reach = reach)
    }
    if (home.isScene(device)) {
        return face(if (busy) tr("running…") else tr("scene"), FaceTone.Quiet, DeviceControl.Scene(busy), reach = reach)
    }
    val codes = home.switchCodes(device)
    if (codes.isEmpty()) {
        val words = if (home.statusError(device) != null) tr("no reading") else device.power?.let { tr(it) } ?: tr("no remote state")
        return face(words, FaceTone.Ghost, DeviceControl.None, reach = reach)
    }
    if (codes.size == 1) {
        val code = codes.single()
        val on = home.switchOn(device, code)
        val words = when {
            busy -> tr(if (on) "turning on…" else "turning off…")
            on -> tr("on") + lastKnown
            else -> tr("off") + lastKnown
        }
        return face(words, if (on) FaceTone.Lit else FaceTone.Quiet, DeviceControl.Switch(code, on, busy), lit = on, reach = reach)
    }
    val gangs = codes.map { code -> Gang(code, home.switchLabel(device, code), home.switchOn(device, code), home.isBusy(device, code)) }
    val onGangs = gangs.filter { it.on }
    val words = when {
        busy -> tr("switching…")
        onGangs.isEmpty() -> tr("off") + lastKnown
        onGangs.size == gangs.size -> tr("all on") + lastKnown
        else -> onGangs.joinToString(", ") { it.label } + " " + tr("on") + lastKnown
    }
    return face(words, if (onGangs.isEmpty()) FaceTone.Quiet else FaceTone.Lit, DeviceControl.Gangs(gangs), lit = onGangs.isNotEmpty(), reach = reach)
}

internal data class RoomGroup(val room: String, val faces: List<DeviceFace>)

/** Rooms in the order their first device appears; devices keep the helm's (stable) order. */
internal fun roomGroups(faces: List<DeviceFace>): List<RoomGroup> =
    faces.groupBy { it.room }.map { (room, members) -> RoomGroup(room, members) }

/** The house as a whole, for the header line. */
internal data class HouseSummary(val devices: Int, val reachable: Int, val on: Int) {
    /** True when nothing can be switched or read live right now. */
    /** Nothing answers: the snapshot is all the screen has. */
    val unreachable get() = devices > 0 && reachable == 0
}

internal fun houseSummary(faces: List<DeviceFace>): HouseSummary = HouseSummary(
    devices = faces.size,
    reachable = faces.count { it.reach == Reach.Live || it.reach == Reach.Stale },
    on = faces.count { it.lit },
)

/**
 * What a tap asked for, kept until the helm confirms or refuses it. [HomeState.toggle] flips the
 * switch optimistically and quietly restores it when the device does not confirm; this notices
 * that restore and turns it into a visible, per-row "didn't switch" — no data-layer change.
 */
internal class ToggleWatch(private val home: HomeState) {
    data class Failure(val code: String, val atMs: Long, val stillOn: Boolean, val reason: String?)

    private data class Ask(val code: String, val desired: Boolean)

    private val asks = mutableStateMapOf<String, Ask>()
    val failures = mutableStateMapOf<String, Failure>()

    fun tap(device: HomeDevice, code: String) {
        val latest = home.devices?.firstOrNull { it.id == device.id } ?: device
        val wasOn = home.switchOn(latest, code)
        home.toggle(latest, code)
        if (home.isBusy(latest, code)) {
            asks[device.id] = Ask(code, !wasOn)
            failures.remove(device.id)
        }
    }

    /** True while any watched command is in flight — read inside snapshotFlow to know when to settle. */
    fun inFlight(): List<Boolean> = asks.keys.map { id -> home.devices?.firstOrNull { it.id == id }?.let { home.isBusy(it) } ?: false }

    fun settle() {
        for ((id, ask) in asks.toMap()) {
            val device = home.devices?.firstOrNull { it.id == id }
            if (device == null) { asks.remove(id); continue }
            if (home.isBusy(device)) continue
            asks.remove(id)
            val now = home.switchOn(device, ask.code)
            if (now != ask.desired) {
                val reason = home.error?.takeIf { it.startsWith(device.name + ":") }?.removePrefix(device.name + ":")?.trim()
                failures[id] = Failure(ask.code, nowMs(), now, reason)
            }
        }
    }

    fun clear(id: String, atMs: Long) {
        if (failures[id]?.atMs == atMs) failures.remove(id)
    }

    /** A device-attributed error the rows already show, so the header need not repeat it. */
    fun owns(error: String?): Boolean =
        error != null && home.devices.orEmpty().any { device -> error.startsWith(device.name + ":") && failures.containsKey(device.id) }
}
