package online.luchik.helm.state

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import online.luchik.helm.net.HelmClient

val acModes = listOf("cool", "heat", "dry", "fan", "smart")
val acFans = listOf("auto", "low", "med", "high")

data class AcSnapshot(
    val power: String, val mode: String, val temp: Int, val fan: String, val timers: List<String>,
    /** v2: the remembered state is older than 12 h. */
    val stale: Boolean = false,
    /** v2: seconds since the controller last accepted a command. */
    val ageS: Long? = null,
    /** v2: e.g. "Remembered state from Nov 9 — the AC can't report its real state". */
    val staleReason: String? = null,
)

fun parseAcSnapshot(body: JsonObject): AcSnapshot {
    val temp = body["temp"]?.jsonPrimitive?.intOrNull
    val mode = body.str("mode")
    val fan = body.str("fan")
    require(temp != null && temp in 16..30 && mode in acModes && fan in acFans) { "Invalid remembered AC state" }
    return AcSnapshot(body.str("power")?.takeIf { it in setOf("on", "off") } ?: "unknown", mode!!, temp, fan!!,
        (body["timers"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }?.take(8).orEmpty(),
        stale = body.bool("stale") == true,
        ageS = body.long("ageS")?.takeIf { it >= 0 },
        staleReason = body.str("staleReason"))
}

data class AcCommand(val action: String, val temp: Int? = null, val mode: String? = null, val fan: String? = null,
    val power: String? = null, val timer: String? = null, val minutes: Int? = null) {
    fun json(): JsonObject {
        require(temp == null || temp in 16..30)
        require(mode == null || mode in acModes)
        require(fan == null || fan in acFans)
        val setting = temp != null || mode != null || fan != null
        require(when (action) {
            "on", "set" -> power == null && timer == null && minutes == null
            "off" -> !setting && power == null && timer == null && minutes == null
            "sync" -> !setting && power in setOf("on", "off") && timer == null && minutes == null
            "timer" -> !setting && power == null && ((timer == "cancel" && minutes == null) || (timer == "off" && minutes in 1..1440))
            else -> false
        }) { "Unsupported AC command" }
        return buildJsonObject {
            put("action", action)
            temp?.let { put("temp", it) }; mode?.let { put("mode", it) }; fan?.let { put("fan", it) }
            power?.let { put("power", it) }; timer?.let { put("timer", it) }; minutes?.let { put("minutes", it) }
        }
    }
}

/** Last accepted controller memory, never a physical temperature or power reading. */
class AirConditionerState(private val client: HelmClient, private val scope: CoroutineScope) {
    var snapshot by mutableStateOf<AcSnapshot?>(null); private set
    var loading by mutableStateOf(false); private set
    var busy by mutableStateOf(false); private set
    var error by mutableStateOf<String?>(null); private set
    var message by mutableStateOf<String?>(null); private set
    suspend fun refresh() {
        if (loading || busy) return
        loading = true
        try { snapshot = client.acStatus(); error = null }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { error = "AC control unavailable. Refresh to check the home bridge." }
        finally { loading = false }
    }
    fun send(command: AcCommand): Boolean {
        if (busy || loading || snapshot == null || error != null) return false
        if (snapshot?.power == "unknown" && command.action != "sync") return false
        val body = command.json()
        busy = true; message = null
        scope.launch {
            try {
                val accepted = client.acCommand(body)
                snapshot = accepted
                if (accepted == null) error = "Command accepted but controller memory unavailable. Refresh before another command."
                message = if (command.action == "sync") "Memory corrected · no IR command sent"
                    else "Command accepted · remembered state; check the AC physically"
            } catch (cancelled: CancellationException) {
                error = "AC command interrupted; physical state unknown. No automatic retry."
                throw cancelled
            } catch (_: Exception) { error = "AC command not confirmed; physical state unknown. No automatic retry." }
            finally { busy = false }
        }
        return true
    }
}
