package online.luchik.helm.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.longOrNull
import online.luchik.helm.net.HelmClient
import online.luchik.helm.Storage
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/** v2 (docs/ops/DEVICES-API.md): one channel of a multi-gang switch and its own name ("Kitchen"). */
@Serializable
data class GangName(val code: String, val name: String)

/** v2: one command the helm can send for a device (`bool` switch, `enum` curtain control, `percent`). */
@Serializable
data class DeviceCommand(
    val code: String,
    val type: String,
    val label: String? = null,
    val values: List<String> = emptyList(),
    val min: Int? = null,
    val max: Int? = null,
)

/** v2: the last live reading of a row that is not live now — shown as "last seen", never as current. */
@Serializable
data class LastKnown(val status: JsonObject, val at: Long)

/** One Tuya device as the bridge snapshot sees it. */
@Serializable
data class HomeDevice(
    val id: String,
    val name: String,
    val online: Boolean,
    val power: String?,
    val status: JsonObject,
    /** Tuya product category (`kg`, `clkg`, `wxkg`, `mcs`, `pir`, …). */
    val category: String? = null,
    val active: Boolean = false,
    val usageCount: Int = 0,
    val activeSeconds: Double = 0.0,
    val timeCount: Int = 0,
    val relevance: Double = 0.0,
    val contextReason: String? = null,
    // ---- v2, all optional: a v1 helm and rows cached before v2 decode unchanged.
    /** `switch`, `curtain`, `door_sensor`, `motion_sensor`, `scene_button`, `gateway`, `ir_remote`. */
    val kind: String? = null,
    /** `lan`, `lan_push`, `ir`, `unavailable`. */
    val source: String? = null,
    /** `online`, `offline` (path works, device silent) or `unknown` (path broken: hub, gateway, key). */
    val availability: String? = null,
    val reason: String? = null,
    /** One sentence already phrased for the owner. */
    val reasonText: String? = null,
    /** False: render no actuators. Null: a v1 helm — fall back to `online`. */
    val controllable: Boolean? = null,
    val controls: List<DeviceCommand> = emptyList(),
    val gangs: List<GangName> = emptyList(),
    val lastSeenAt: Long? = null,
    val lastKnown: LastKnown? = null,
    val stale: Boolean = false,
)

/** v2 house-level LAN health (`home.lan` in the snapshot); null on a v1 helm. */
data class HouseLan(
    val state: String,
    val reason: String?,
    val reasonText: String?,
    val rekeyNeeded: Boolean,
    val lastOkAt: Long?,
    val checkedAt: Long?,
)

/** One home-activity row (schema shared with the bridge ring). */
data class HomeEvent(
    val id: Long,
    val ts: Long,
    val deviceId: String,
    val name: String,
    val code: String,
    val value: String,
    val kind: String,
    val physical: Boolean?,
    val source: String,
    val key: String,
)

data class HomeFeed(val events: List<HomeEvent>, val cursor: Long)
data class HomeSnapshot(val devices: List<HomeDevice>, val observedAt: Long, val stale: Boolean, val lan: HouseLan? = null)

private const val FEED_CAP = 200

/**
 * The Home sheet's brain: device tiles + the live activity feed.
 *
 * Hydrates on open, ingests `tiller/home/events` SSE batches, and re-arms the
 * helm's demand window every 4 minutes while the sheet is open (the server
 * only polls the bridge — and the bridge only spends cloud quota — while
 * someone recently asked). Rows upsert by `key`: a stamped LAN row returns
 * with a new id but its old key and must replace, not duplicate.
 */
private val switchCodeRe = Regex("switch_\\d+")

internal fun isPowerSwitchCode(code: String): Boolean =
    code == "switch" || code == "switch_led" || switchCodeRe.matches(code)

class HomeState(private val client: HelmClient, private val scope: CoroutineScope) {
    val infrared = InfraredState(client, scope)
    val airConditioner = AirConditionerState(client, scope)
    val television = TelevisionState(client, scope)
    private val cacheKey = "home.devices.v1:${client.baseUrl.trimEnd('/')}"
    private val cacheJson = Json { ignoreUnknownKeys = true }
    private fun cachedDevices(): List<HomeDevice>? = runCatching {
        Storage.get(cacheKey)?.let { cacheJson.decodeFromString<List<HomeDevice>>(it) }
    }.getOrNull()
    private fun persistDevices() {
        devices?.let { rows -> runCatching { Storage.put(cacheKey, cacheJson.encodeToString(rows)) } }
    }

    var devices by mutableStateOf<List<HomeDevice>?>(cachedDevices())
        private set
    val events = mutableStateListOf<HomeEvent>() // newest first
    var cursor by mutableStateOf(0L)
        private set
    private val pending = mutableStateMapOf<String, String>()
    private data class Reading(val at: Long, val value: JsonElement)
    private val readings = mutableMapOf<String, Reading>()
    var error by mutableStateOf<String?>(null)
        private set
    var loading by mutableStateOf(false)
        private set
    /** True when the visible tiles are the last successful snapshot. */
    var stale by mutableStateOf(devices != null)
        private set
    /** v2 house health from the last snapshot read (null on a v1 helm or before the first read). */
    var lan by mutableStateOf<HouseLan?>(null)
        private set
    /** When the bridge computed the snapshot on screen, ms; 0 until one has been read this session. */
    var observedAt by mutableStateOf(0L)
        private set

    /** Tuya also exposes configuration booleans such as `switch_backlight`.
     * Those are not power gangs and must never become tappable light actions. */
    /** Every boolean power-switch code, newest snapshot first. Error stubs still
     *  get the house's usual gangs so a cloud flap doesn't hide the chips. */
    fun switchCodes(device: HomeDevice): List<String> {
        val fromStatus = device.status.entries
            .filter { (key, value) ->
                isPowerSwitchCode(key) && (value as? JsonPrimitive)?.booleanOrNull != null
            }
            .map { it.key }
            .sorted()
        if (fromStatus.isNotEmpty()) return fromStatus
        if (!isSwitchKind(device) || isScene(device) || isSensor(device) || isWifiCurtain(device)) {
            return emptyList()
        }
        return if (looksDualGang(device)) listOf("switch_1", "switch_2") else listOf("switch_1")
    }

    /** First `switch*` boolean status code — the web tile's toggle semantics. */
    fun powerCode(device: HomeDevice): String? = switchCodes(device).firstOrNull()

    fun isWifiCurtain(device: HomeDevice): Boolean =
        device.category == "clkg" ||
            (device.status["control"] as? JsonPrimitive)?.isString == true

    fun isCurtain(device: HomeDevice): Boolean =
        isWifiCurtain(device) || "curtain" in device.name.lowercase()

    fun isScene(device: HomeDevice): Boolean =
        device.category == "wxkg" || device.name.lowercase().contains("scene")

    fun isSensor(device: HomeDevice): Boolean {
        val cat = device.category
        if (cat == "mcs" || cat == "pir") return true
        val name = device.name.lowercase()
        return "sensor" in name || "motion" in name || "door" in name
    }

    fun isSwitchKind(device: HomeDevice): Boolean {
        val cat = device.category
        if (cat == "kg" || cat == "tdq") return true
        return device.status.entries.any { (key, value) ->
            isPowerSwitchCode(key) && (value as? JsonPrimitive)?.booleanOrNull != null
        }
    }

    fun looksDualGang(device: HomeDevice): Boolean {
        val name = device.name.lowercase()
        return "&" in name || "outside" in name || "main light" in name ||
            ("curtain" in name && !isWifiCurtain(device))
    }

    fun switchLabel(device: HomeDevice, code: String): String {
        device.gangs.firstOrNull { it.code == code }?.let { return it.name.lowercase() }
        val name = device.name.lowercase()
        return when {
            "bathroom" in name && "laundry" in name -> if (code == "switch_1") "laundry" else "bath"
            "outside" in name -> if (code == "switch_1") "1" else "2"
            "main light" in name -> if (code == "switch_1") "kitchen" else "living"
            else -> code.removePrefix("switch_")
        }
    }

    fun switchOn(device: HomeDevice, code: String): Boolean =
        (device.status[code] as? JsonPrimitive)?.booleanOrNull == true

    fun isBusy(device: HomeDevice, code: String? = null): Boolean =
        pending[device.id]?.let { code == null || it == code } == true

    private fun withStatus(device: HomeDevice, status: JsonObject): HomeDevice {
        val switches = status.filterKeys { isPowerSwitchCode(it) }.values.mapNotNull { (it as? JsonPrimitive)?.booleanOrNull }
        return device.copy(status = status,
            power = if (switches.isEmpty()) device.power else if (switches.any { it }) "on" else "off",
            active = if (switches.isEmpty()) device.active else device.online && switches.any { it })
    }

    private fun patchStatus(deviceId: String, code: String, value: JsonElement) {
        devices = devices?.map { device ->
            if (device.id == deviceId) withStatus(device, JsonObject(device.status + (code to value))) else device
        }
    }

    private fun observe(deviceId: String, code: String, value: JsonElement, at: Long) {
        val key = "$deviceId:$code"
        if (at < (readings[key]?.at ?: 0L)) return
        readings[key] = Reading(at, value)
        if (pending[deviceId] != code) patchStatus(deviceId, code, value)
    }

    private fun mergeSnapshot(snapshot: HomeSnapshot) {
        val previous = devices.orEmpty().associateBy { it.id }
        val incoming = snapshot.devices.associateBy { it.id }
        val order = previous.keys.filter { it in incoming } + incoming.keys.filter { it !in previous }
        devices = order.map { deviceId ->
            val device = incoming.getValue(deviceId)
            val status = device.status.toMutableMap()
            for ((code, value) in device.status) {
                val key = "$deviceId:$code"
                if (snapshot.observedAt >= (readings[key]?.at ?: 0L) && !snapshot.stale) readings[key] = Reading(snapshot.observedAt, value)
            }
            for ((key, reading) in readings) {
                if (key.startsWith("$deviceId:") && reading.at >= snapshot.observedAt) status[key.substringAfter(':')] = reading.value
            }
            pending[deviceId]?.let { code -> previous[deviceId]?.status?.get(code)?.let { status[code] = it } }
            withStatus(device, JsonObject(status))
        }
    }

    fun statusError(device: HomeDevice): String? =
        (device.status["error"] as? JsonPrimitive)?.takeIf { it.isString }?.content

    fun sensorSummary(device: HomeDevice): String {
        if (!device.online) return "offline"
        statusError(device)?.let { return "no reading" }
        val bits = mutableListOf<String>()
        doorState(device)?.let { bits += if (it) "open" else "closed" }
        pirState(device)?.let { bits += if (it) "motion" else "still" }
        batteryPercent(device)?.let { bits += "$it%" }
        if (tamper(device) == true) bits += "tamper"
        return bits.joinToString(" · ").ifEmpty { "sensor" }
    }

    fun curtainSummary(device: HomeDevice): String {
        if (!device.online) return "offline"
        val bits = mutableListOf<String>()
        if (isWifiCurtain(device)) bits += "curtain"
        percentState(device)?.let { bits += "$it%" }
        (device.status["control"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.let { bits += it }
        statusError(device)?.let { if (bits.isEmpty()) return "curtain · no reading" }
        return bits.joinToString(" · ").ifEmpty { "curtain" }
    }

    private fun doorState(device: HomeDevice): Boolean? =
        (device.status["doorcontact_state"] as? JsonPrimitive)?.booleanOrNull

    private fun pirState(device: HomeDevice): Boolean? {
        val p = device.status["pir"] as? JsonPrimitive ?: return null
        return p.booleanOrNull ?: when (p.content.lowercase()) {
            "pir", "true", "1" -> true
            "none", "false", "0" -> false
            else -> null
        }
    }

    private fun tamper(device: HomeDevice): Boolean? =
        (device.status["temper_alarm"] as? JsonPrimitive)?.booleanOrNull

    private fun batteryPercent(device: HomeDevice): Int? = numberOf(device.status, "battery_percentage")?.toInt()

    private fun percentState(device: HomeDevice): Int? =
        numberOf(device.status, "percent_state")?.toInt()
            ?: numberOf(device.status, "percent_control")?.toInt()

    private fun numberOf(status: JsonObject, key: String): Double? {
        val p = status[key] as? JsonPrimitive ?: return null
        return p.doubleOrNull ?: p.longOrNull?.toDouble() ?: p.content.toDoubleOrNull()
    }

    suspend fun open() {
        if (loading) return
        error = null
        loading = true
        try {
            val snapshot = client.tuyaSnapshot()
            mergeSnapshot(snapshot)
            stale = snapshot.stale
            lan = snapshot.lan
            observedAt = snapshot.observedAt
            if (pending.isEmpty()) persistDevices()
        } catch (err: CancellationException) {
            throw err
        } catch (err: Exception) {
            stale = devices != null
            error = err.message ?: "could not read the house"
        } finally {
            loading = false
        }
        rearm()
    }

    suspend fun rearm() {
        try {
            val feed = client.homeEvents(cursor)
            ingest(feed.events, feed.cursor)
        } catch (err: CancellationException) {
            throw err
        } catch (err: Exception) {
            error = err.message ?: "home activity is unavailable"
        }
    }

    /** SSE ingest — `tiller/home/events` params. */
    fun applyEvents(params: JsonObject) {
        val batch = params["events"]?.jsonArray?.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            HomeEvent(
                id = o.long("id") ?: return@mapNotNull null,
                ts = o.long("ts") ?: 0L,
                deviceId = o.str("deviceId") ?: "",
                name = o.str("name") ?: "",
                code = o.str("code") ?: "",
                value = labelOf(o["value"]) ?: o["value"]?.toString() ?: "",
                kind = o.str("kind") ?: "report",
                physical = o.bool("physical"),
                source = o.str("source") ?: "cloud",
                key = o.str("key") ?: "",
            )
        } ?: return
        ingest(batch, params.long("cursor") ?: cursor)
    }

    private fun ingest(batch: List<HomeEvent>, newCursor: Long) {
        if (batch.isEmpty()) {
            if (newCursor > cursor) cursor = newCursor
            return
        }
        // The batch may carry key duplicates (bridge re-fetch overlap) —
        // upsert newest-per-key or the keyed list crashes the sheet.
        val byKey = batch.associateBy { it.key }
        events.removeAll { it.key in byKey.keys }
        for (event in byKey.values) events.add(event)
        events.sortByDescending { it.ts }
        while (events.size > FEED_CAP) events.removeAt(events.size - 1)
        for (event in byKey.values.sortedWith(compareBy<HomeEvent> { it.ts }.thenBy { it.id })) {
            if (event.kind != "report" || event.ts <= 0 || event.ts > nowMs() + 60_000) continue
            val value = runCatching { cacheJson.parseToJsonElement(event.value) }.getOrElse { JsonPrimitive(event.value) }
            observe(event.deviceId, event.code, value, event.ts)
        }
        if (pending.isEmpty()) persistDevices()
        if (newCursor > cursor) cursor = newCursor
    }

    fun toggle(device: HomeDevice, code: String? = null) {
        val switch = code ?: powerCode(device) ?: return
        val latest = devices?.find { it.id == device.id } ?: return
        if (!latest.online || latest.controllable == false || isBusy(latest) || !isPowerSwitchCode(switch)) return
        val current = (latest.status[switch] as? JsonPrimitive)?.booleanOrNull ?: (latest.power == "on")
        pending[device.id] = switch
        error = null
        val desired = !current
        patchStatus(device.id, switch, JsonPrimitive(desired))
        scope.launch {
            try {
                client.tuyaCommand(device.id, switch, JsonPrimitive(desired))
                var settled = false
                repeat(2) { attempt ->
                    if (settled) return@repeat
                    if (attempt > 0) delay(400)
                    val shadow = client.tuyaShadow(device.id)
                    for ((shadowCode, value) in shadow) observe(device.id, shadowCode, value, nowMs())
                    settled = (shadow[switch] as? JsonPrimitive)?.booleanOrNull == desired
                }
                if (!settled) throw IllegalStateException("${device.name}: the switch did not confirm the change")
                stale = false
            } catch (err: CancellationException) {
                patchStatus(device.id, switch, readings["${device.id}:$switch"]?.value ?: JsonPrimitive(current))
                throw err
            } catch (err: Exception) {
                patchStatus(device.id, switch, readings["${device.id}:$switch"]?.value ?: JsonPrimitive(current))
                stale = devices != null
                error = "${device.name}: ${err.message ?: "state not confirmed"}"
            } finally {
                pending.remove(device.id)
                if (pending.isEmpty()) persistDevices()
            }
        }
    }

    /** Scene button (`wxkg`) — fire switch_1 true; offline tiles stay inert. */
    fun scene(device: HomeDevice) {
        if (isBusy(device) || !device.online || device.controllable == false) return
        pending[device.id] = "switch_1"
        error = null
        scope.launch {
            try {
                client.tuyaCommand(device.id, "switch_1", JsonPrimitive(true))
            } catch (err: Exception) {
                error = err.message
            } finally {
                pending.remove(device.id)
            }
        }
    }

    /** WiFi curtain: control = open | stop | close, then a verify refresh. */
    fun curtain(device: HomeDevice, action: String) {
        if (isBusy(device) || !device.online || device.controllable == false || action !in listOf("open", "stop", "close")) return
        pending[device.id] = "control"
        error = null
        scope.launch {
            try {
                client.tuyaCommand(device.id, "control", JsonPrimitive(action))
                delay(1200)
                mergeSnapshot(client.tuyaSnapshot())
            } catch (err: Exception) {
                error = err.message
            } finally {
                pending.remove(device.id)
            }
        }
    }
}
