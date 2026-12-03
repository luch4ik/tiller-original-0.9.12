package online.luchik.helm.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import online.luchik.helm.net.HelmClient
import kotlin.random.Random

data class InfraredRemote(
    val id: String,
    val name: String,
    val kind: String,
    val available: Boolean,
    val keys: List<String>,
    val reason: String? = null,
)

data class InfraredControl(val label: String, val key: String, val group: String)

/** Every learned key remains available; labels never manufacture a command. */
fun infraredControls(remote: InfraredRemote): List<InfraredControl> {
    val aliases = listOf(
        Triple("Power", "Power toggle", listOf("power", "power_toggle")),
        Triple("Power", "On", listOf("on", "power_on")),
        Triple("Power", "Off", listOf("off", "power_off")),
        Triple("Sound", "Volume down", listOf("voldown", "vol_down", "volume_down", "volume-", "vol-", "volminus", "volume_minus")),
        Triple("Sound", "Mute", listOf("mute", "mute_toggle")),
        Triple("Sound", "Volume up", listOf("volup", "vol_up", "volume_up", "volume+", "vol+", "volplus", "volume_plus")),
        Triple("Navigation", "Up", listOf("up", "nav_up")),
        Triple("Navigation", "Left", listOf("left", "nav_left")),
        Triple("Navigation", "OK", listOf("ok", "enter", "select")),
        Triple("Navigation", "Right", listOf("right", "nav_right")),
        Triple("Navigation", "Down", listOf("down", "nav_down")),
        Triple("Navigation", "Back", listOf("back", "return", "exit")),
        Triple("Navigation", "Home", listOf("home")),
        Triple("Navigation", "Menu", listOf("menu", "settings")),
        Triple("Channels", "Channel down", listOf("chdown", "ch_down", "channel_down", "channel-", "ch-")),
        Triple("Channels", "Channel up", listOf("chup", "ch_up", "channel_up", "channel+", "ch+")),
        Triple("Playback", "Play", listOf("play")),
        Triple("Playback", "Pause", listOf("pause")),
        Triple("Playback", "Play / pause", listOf("play_pause", "playpause")),
        Triple("Playback", "Stop", listOf("stop")),
        Triple("Playback", "Previous", listOf("previous", "prev", "rewind")),
        Triple("Playback", "Next", listOf("next", "forward")),
        Triple("Input", "Input", listOf("input", "source", "input_toggle")),
    )
    if (remote.kind == "ac") return remote.keys.distinct().map { key ->
        InfraredControl(if (key.lowercase() == "power") "Power toggle" else key.replace('_', ' ').replace('-', ' '), key, "Learned AC presets")
    }
    return remote.keys.distinct().mapIndexed { index, key ->
        val match = aliases.indexOfFirst { key.lowercase() in it.third }
        val control = if (match >= 0) InfraredControl(aliases[match].second, key, aliases[match].first)
            else InfraredControl(key.replace('_', ' ').replace('-', ' '), key,
                if (key.all(Char::isDigit)) "Channels" else "Other learned controls")
        (if (match >= 0) match else aliases.size + index) to control
    }.sortedBy { it.first }.map { it.second }
}

class InfraredState(private val client: HelmClient, private val scope: CoroutineScope) {
    var remotes by mutableStateOf<List<InfraredRemote>?>(null)
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    val messages = mutableStateMapOf<String, String>()
    private val pending = mutableStateMapOf<String, Boolean>()

    fun isBusy(remote: InfraredRemote): Boolean = pending[remote.id] == true

    suspend fun refresh() {
        if (loading) return
        loading = true
        try {
            remotes = client.infraredRemotes()
            error = null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            error = "IR capabilities unavailable. Check the local blaster and bridge."
        } finally {
            loading = false
        }
    }

    fun send(remote: InfraredRemote, key: String): Boolean {
        val current = remotes?.firstOrNull { it.id == remote.id } ?: return false
        if (error != null || !current.available || key !in current.keys || isBusy(current)) return false
        pending[current.id] = true
        messages.remove(current.id)
        val requestId = "ir-${nowMs()}-${Random.nextLong().toString(16)}"
        scope.launch {
            try {
                client.infraredCommand(current.id, key, requestId)
                messages[current.id] = "Command accepted · check the device; no physical readback"
            } catch (cancelled: CancellationException) {
                messages[current.id] = "Command interrupted; physical state unknown. No automatic retry."
                throw cancelled
            } catch (failure: Exception) {
                messages[current.id] = "Command not confirmed; physical state unknown. No automatic retry."
            } finally {
                pending.remove(current.id)
            }
        }
        return true
    }
}
