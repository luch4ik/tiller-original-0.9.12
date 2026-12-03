package online.luchik.helm.assistant

import android.app.KeyguardManager
import android.content.Context
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import online.luchik.helm.ClapLight
import online.luchik.helm.Storage
import online.luchik.helm.clapOffTargets
import online.luchik.helm.net.HelmClient
import java.security.MessageDigest

@Serializable
internal data class AmbientConfig(
    val wakeEnabled: Boolean = false,
    val clapEnabled: Boolean = false,
    val allowLockedClaps: Boolean = false,
    val minutes: Int = 30,
    val lights: List<ClapLight> = emptyList(),
    val workspace: String = "",
)

internal object AmbientPreferences {
    private val json = Json { ignoreUnknownKeys = true }
    private fun preferences(context: Context) = context.getSharedPreferences("tiller-ambient", Context.MODE_PRIVATE)
    /** Bound to the pairing, not the bearer: the bearer rotates daily (C2) and must not clear the lights. */
    fun workspace(): String {
        val base = Storage.get("url") ?: return ""
        val pairing = online.luchik.helm.state.Pairing.id() ?: return ""
        return MessageDigest.getInstance("SHA-256").digest("$base\u0000$pairing".toByteArray()).joinToString("") { "%02x".format(it) }
    }
    fun load(context: Context): AmbientConfig {
        val saved = runCatching {
            json.decodeFromString<AmbientConfig>(preferences(context).getString("config", null) ?: "")
        }.getOrElse { AmbientConfig(wakeEnabled = WakeTemplates.load(context).size == 3) }
        return saved.copy(minutes = saved.minutes.takeIf { it in setOf(30, 120) } ?: 30).let {
            if (it.workspace.isNotBlank() && it.workspace == workspace()) it else it.copy(clapEnabled = false, allowLockedClaps = false, lights = emptyList(), workspace = workspace())
        }
    }
    fun save(context: Context, config: AmbientConfig) {
        require(config.minutes in setOf(30, 120) && config.lights.size <= 12)
        check(preferences(context).edit().putString("config", json.encodeToString(config.copy(workspace = workspace()))).commit())
    }
}

internal object ClapLights {
    suspend fun turnOff(context: Context, config: AmbientConfig): String = withTimeout(30_000) {
        check(config.clapEnabled && config.workspace.isNotBlank() && AmbientPreferences.workspace() == config.workspace) {
            "Workspace changed. Select your lights again."
        }
        fun authorized() = AmbientPreferences.workspace() == config.workspace &&
            (config.allowLockedClaps || !context.getSystemService(KeyguardManager::class.java).isDeviceLocked)
        check(authorized()) { "Unlock the phone for clap controls, or explicitly enable locked-screen lights-off."
        }
        val base = checkNotNull(Storage.get("url"))
        val token = checkNotNull(Storage.get("token"))
        val http = HttpClient(OkHttp)
        try {
            val client = HelmClient(http, base, token)
            val targets = clapOffTargets(config.lights, client.tuyaSnapshot(), System.currentTimeMillis())
            var confirmed = 0
            for (target in targets) {
                check(authorized()) { "Clap controls paused."
                }
                client.tuyaCommand(target.deviceId, target.code, JsonPrimitive(false))
                check((client.tuyaShadow(target.deviceId)[target.code] as? JsonPrimitive)?.booleanOrNull == false) {
                    "Lights-off was not confirmed. No automatic retry."
                }
                confirmed++
            }
            if (targets.isEmpty()) "Selected lights already report off." else "$confirmed lighting circuits report off."
        } finally { http.close() }
    }
}
