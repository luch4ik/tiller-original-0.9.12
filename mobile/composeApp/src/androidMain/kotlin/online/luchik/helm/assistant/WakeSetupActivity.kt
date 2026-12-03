package online.luchik.helm.assistant

import android.Manifest
import android.app.role.RoleManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.*
import online.luchik.helm.WakePhrase
import online.luchik.helm.ClapLight
import online.luchik.helm.Storage
import online.luchik.helm.clapLightChoices
import online.luchik.helm.net.HelmClient

/** Isolated setup; does not replace the shared app layout. */
class WakeSetupActivity : ComponentActivity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var recording: Job? = null
    private val samples = mutableListOf<List<FloatArray>>()
    private val status = SetupStatus()
    private var settings by mutableStateOf(AmbientConfig())
    private var lights by mutableStateOf<List<ClapLight>>(emptyList())
    private var loadingLights = false
    private var assistantSettingsOpen = false
    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        status.text = "Permissions updated. Tap your chosen control again."
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        online.luchik.helm.AppContext.ensure(this)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        settings = AmbientPreferences.load(this)
        lights = settings.lights
        val actions = mutableListOf<SetupAction>()
        fun button(label: String, action: () -> Unit) { actions.add(SetupAction(label, action)) }
        status.text = if (WakeTemplates.load(this).size == 3) "A phrase is saved. Listener is " + WakeService.status else "No phrase trained."
        button("Record phrase · repeat three times") {
            if (recording?.isActive == true || !allowed()) return@button
            online.luchik.helm.Media.stopRecording()
            online.luchik.helm.ui.VoiceCall.end()
            stopService(Intent(this, RealtimeService::class.java))
            stopService(Intent(this, WakeService::class.java))
            recording = scope.launch {
                try {
                    delay(300)
                    status.text = "Recording sample "+(samples.size + 1)+" of 3 — speak now"
                    val pcm = WakeAudio.capture()
                    val features = try { withContext(Dispatchers.Default) { WakePhrase.features(pcm) } } finally { pcm.fill(0) }
                    check(features.isNotEmpty()) { "No clear 1–3 second phrase. Try again." }
                    check(samples.all { WakePhrase.distance(features, it) < .24f }) { "Samples sound different. Repeat the same phrase at the same distance." }
                    samples.add(features)
                    if (samples.size == 3) {
                        WakeTemplates.save(this@WakeSetupActivity, samples); samples.clear()
                        changeSettings(settings.copy(wakeEnabled = true))
                        status.text = "Three samples saved. Test detection before relying on it."
                    } else status.text = "Sample saved. Tap Record again ("+samples.size+"/3)."
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (error: Exception) { status.text = error.message ?: "Recording failed." }
            }
        }
        button("Test phrase locally · no network") {
            if (recording?.isActive == true || !allowed()) return@button
            online.luchik.helm.Media.stopRecording()
            online.luchik.helm.ui.VoiceCall.end()
            stopService(Intent(this, RealtimeService::class.java))
            stopService(Intent(this, WakeService::class.java))
            recording = scope.launch {
                try {
                    val templates = WakeTemplates.load(this@WakeSetupActivity)
                    check(templates.size == 3) { "Record three samples first." }
                    delay(300); status.text = "Say your phrase now"
                    val pcm = WakeAudio.capture()
                    val match = try { withContext(Dispatchers.Default) { WakePhrase.matches(WakePhrase.features(pcm), templates) } } finally { pcm.fill(0) }
                    status.text = if (match) "Phrase matched locally." else "No match. Try again or retrain."
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (error: Exception) { status.text = error.message ?: "Test failed." }
            }
        }
        button("Test double clap locally · no light commands") {
            if (recording?.isActive == true || !allowed()) return@button
            online.luchik.helm.Media.stopRecording()
            online.luchik.helm.ui.VoiceCall.end()
            recording = scope.launch {
                try {
                    online.luchik.helm.AssistantPlatform.releaseMicrophone()
                    status.text = "Clap twice now · ten-second local test · no light commands"
                    val matched = withTimeoutOrNull(10_000) { WakeAudio.awaitTrigger(emptyList(), true) { true } }
                    status.text = if (matched == WakeTrigger.DoubleClap) "Double clap detected locally. No lights were changed." else "No double clap detected. Try two sharp claps about half a second apart."
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (error: Exception) { status.text = error.message ?: "Clap test failed." }
            }
        }
        button("Enable screen-off listening") {
            if (recording?.isActive == true || !allowed()) return@button
            if (settings.wakeEnabled && WakeTemplates.load(this).size != 3) { status.text = "Record three samples first, or disable wake phrase for clap-only listening."; return@button }
            if (settings.clapEnabled && settings.lights.isEmpty()) { status.text = "Select your lighting circuits first."; return@button }
            AmbientPreferences.save(this, settings)
            online.luchik.helm.Media.stopRecording()
            online.luchik.helm.ui.VoiceCall.end()
            stopService(Intent(this, RealtimeService::class.java))
            runCatching { ContextCompat.startForegroundService(this, Intent(this, WakeService::class.java)) }
                .onSuccess { status.text = "Start requested. Check the persistent Tiller wake notification." }
                .onFailure { status.text = "Could not start listener: " + it.javaClass.simpleName }
        }
        button("Stop listening / cancel recording") {
            recording?.cancel(); stopService(Intent(this, WakeService::class.java)); status.text = "Stopped."
        }
        button("Delete trained phrase") {
            recording?.cancel(); samples.clear(); stopService(Intent(this, WakeService::class.java))
            WakeTemplates.clear(this); status.text = "Trained phrase deleted."
            changeSettings(settings.copy(wakeEnabled = false))
        }
        button("Choose default digital assistant") {
            assistantSettingsOpen = true
            runCatching {
                startActivity(Intent(Settings.ACTION_VOICE_INPUT_SETTINGS))
            }
                .recoverCatching { startActivity(Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)) }
                .onFailure { assistantSettingsOpen = false; status.text = "Open Android Settings → Apps → Default apps → Digital assistant." }
        }
        button("Back to Tiller") { finish() }
        setContent { AssistantSetupScreen(status, actions, settings, lights, ::changeSettings, ::loadLights) }
    }
    private fun changeSettings(next: AmbientConfig) {
        stopService(Intent(this, WakeService::class.java))
        settings = next.copy(workspace = AmbientPreferences.workspace())
        AmbientPreferences.save(this, settings)
    }
    private fun loadLights() {
        if (loadingLights) return
        val base = Storage.get("url")
        val token = Storage.get("token")
        val pairing = online.luchik.helm.state.Pairing.id()
        if (base.isNullOrBlank() || token.isNullOrBlank()) { status.text = "Pair Tiller with your workspace first."; return }
        loadingLights = true
        status.text = "Reading lighting circuits · no command will be sent"
        scope.launch {
            val http = HttpClient(OkHttp)
            try {
                val snapshot = withTimeout(20_000) { HelmClient(http, base, token).tuyaSnapshot() }
                check(Storage.get("url") == base && online.luchik.helm.state.Pairing.id() == pairing && !snapshot.stale)
                lights = clapLightChoices(snapshot).filter { target -> snapshot.devices.any { it.id == target.deviceId && it.online } }
                status.text = if (lights.isEmpty()) "No live lighting circuits available. Check the home bridge." else "Choose only circuits connected to lights."
            } catch (_: TimeoutCancellationException) { status.text = "Reading lights timed out. Check the home bridge and try again." }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { status.text = "Could not read live lights. Check the home bridge and try again." }
            finally { loadingLights = false; http.close() }
        }
    }
    private fun allowed(): Boolean {
        val needed = mutableListOf(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) needed.add(Manifest.permission.POST_NOTIFICATIONS)
        val missing = needed.filter { ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) { permissions.launch(missing.toTypedArray()); return false }
        return true
    }
    override fun onStop() { recording?.cancel(); super.onStop() }
    override fun onResume() {
        super.onResume()
        if (assistantSettingsOpen) {
            assistantSettingsOpen = false
            val selected = Build.VERSION.SDK_INT >= 29 && getSystemService(RoleManager::class.java)?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true
            status.text = if (selected) "Tiller is your default digital assistant." else "Choose Tiller under Default digital assistant app in Android Settings."
        }
        val currentWorkspace = AmbientPreferences.workspace()
        if (settings.workspace != currentWorkspace) {
            recording?.cancel()
            stopService(Intent(this, WakeService::class.java))
            settings = AmbientPreferences.load(this)
            lights = settings.lights
            status.text = "Workspace changed. Review local sound controls before starting."
        }
    }
    override fun onDestroy() { scope.cancel(); super.onDestroy() }
}
