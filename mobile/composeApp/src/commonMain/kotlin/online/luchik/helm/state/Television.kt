package online.luchik.helm.state

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import online.luchik.helm.net.HelmClient
import kotlin.uuid.ExperimentalUuidApi
import kotlin.uuid.Uuid

data class TvControl(val id: String, val label: String, val group: String, val valueType: String? = null,
    val min: Int = 0, val max: Int = 100) {
    fun accepts(value: JsonPrimitive?): Boolean = when (valueType) {
        null -> value == null
        "integer" -> value != null && !value.isString && value.intOrNull?.let { it in min..max } == true
        "boolean" -> value != null && !value.isString && value.booleanOrNull != null
        else -> false
    }
}

data class TvSnapshot(val name: String, val available: Boolean, val power: String, val volume: Int?, val muted: Boolean?,
    val observedAt: Long, val commands: List<TvControl>, val reason: String?) {
    fun isFresh(now: Long = nowMs()) = observedAt > 0 && now - observedAt in -60_000..120_000
}

/** Command availability comes from the bridge; a remembered IR state is never accepted as TV readback. */
fun parseTvSnapshot(body: JsonObject): TvSnapshot {
    require(body.str("id") == "samsung-tv" && body.bool("readback") == true) { "Invalid TV readback" }
    val rows = body["commands"] as? JsonArray ?: error("TV capabilities missing")
    val commands = rows.map { row ->
        val obj = row as? JsonObject ?: error("Invalid TV capability")
        val id = obj.str("id") ?: error("Invalid TV command")
        val label = obj.str("label")?.takeIf { it.isNotBlank() && it.length <= 100 } ?: error("Invalid TV label")
        val group = obj.str("group")
        require(Regex("[a-z][a-z0-9_]{0,31}").matches(id) && group in setOf("volume", "power", "navigation", "playback", "input"))
        val value = obj["value"]
        val spec = value as? JsonObject
        require(value == null || spec != null) { "Invalid TV value specification" }
        val type = spec?.str("type")
        require(spec == null || type in setOf("integer", "boolean"))
        val min = spec?.get("min")?.jsonPrimitive?.intOrNull ?: 0
        val max = spec?.get("max")?.jsonPrimitive?.intOrNull ?: 100
        require(min in 0..100 && max in min..100) { "Invalid TV value range" }
        TvControl(id, label, group!!, type, min, max)
    }
    require(commands.distinctBy { it.id }.size == commands.size) { "Duplicate TV capabilities" }
    val volume = (body["volume"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..100 }
    return TvSnapshot(body.str("name") ?: "TV", body.bool("available") == true,
        body.str("power")?.takeIf { it in setOf("on", "off") } ?: "unknown", volume, body.bool("muted"),
        body.long("observedAt") ?: error("TV observation timestamp missing"), commands, body.str("reason"))
        .also { require(it.isFresh()) { "TV capabilities are stale" } }
}

class TelevisionState(private val client: HelmClient, private val scope: CoroutineScope) {
    var snapshot by mutableStateOf<TvSnapshot?>(null); private set
    var loading by mutableStateOf(false); private set
    var busy by mutableStateOf(false); private set
    var error by mutableStateOf<String?>(null); private set
    var message by mutableStateOf<String?>(null); private set

    suspend fun refresh() {
        if (loading || busy) return
        loading = true
        try { snapshot = client.tvStatus(); error = null }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { error = "TV readback unavailable. Refresh to check the local connection." }
        finally { loading = false }
    }

    @OptIn(ExperimentalUuidApi::class)
    fun send(command: String, value: JsonPrimitive? = null): Boolean {
        val current = snapshot ?: return false
        if (busy || loading || error != null || !current.available || !current.isFresh()) return false
        val capability = current.commands.firstOrNull { it.id == command } ?: return false
        if (!capability.accepts(value)) return false
        busy = true; message = null
        val requestId = Uuid.random().toString()
        scope.launch {
            var accepted = false
            try {
                client.tvCommand(command, value, requestId)
                accepted = true
                message = "Command accepted · reading TV state…"
                snapshot = client.tvStatus()
                message = "Command accepted · TV state refreshed"
            } catch (cancelled: CancellationException) {
                error = "TV command interrupted; physical state unknown. No automatic retry."
                throw cancelled
            } catch (_: Exception) {
                error = if (accepted) "Command accepted but TV readback failed. Refresh before another command."
                    else "TV command not confirmed; physical state unknown. No automatic retry."
            } finally { busy = false }
        }
        return true
    }
}
