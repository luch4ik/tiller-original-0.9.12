package online.luchik.helm

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import online.luchik.helm.assistant.RealtimeLaunch
import online.luchik.helm.assistant.RealtimeService
import online.luchik.helm.assistant.WakeService

actual object RealtimeVoice {
    actual val backgroundActive get() = RealtimeService.active && RealtimeService.backgroundAllowed
    actual val supported = true
    // Both drivers run here: WebRTC through RealtimeService, and the bridge
    // lanes through VoiceSocketCall with AndroidVoiceAudio's own AudioRecord /
    // AudioTrack. The socket lanes used to be hidden because that driver was
    // the silent one, which left only the OpenAI lanes — the ones that die when
    // the pool has no realtime credits.
    actual val transports = setOf("webrtc", "websocket")
    actual suspend fun start(link: String, model: String, language: String, background: Boolean) {
        check(!RealtimeService.active) { "End the current voice call first." }
        val config = RealtimeLaunch.parse(link)
        // The pairing, not the bearer: a daily session renewal is not a workspace change.
        val pairing = online.luchik.helm.state.Pairing.id()
        require(model in config.models)
        val permissions = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
        }.filter { ContextCompat.checkSelfPermission(AppContext.app, it) != PackageManager.PERMISSION_GRANTED }
        if (permissions.isNotEmpty()) {
            val granted = suspendCancellableCoroutine<Boolean> { continuation ->
                MediaHost.askPermissions(permissions.toTypedArray()) { results ->
                    if (continuation.isActive) continuation.resume(permissions.all { results[it] == true })
                }
            }
            check(granted) { "Allow microphone and notifications in Android App permissions, then retry." }
        }
        check(Storage.get("url")?.trimEnd('/') == config.base && online.luchik.helm.state.Pairing.id() == pairing) { "Workspace changed. Open voice again." }
        AppContext.app.stopService(Intent(AppContext.app, WakeService::class.java))
        Media.stopRecording()
        VoicePresentation.begin(config.thread)
        RealtimeService.pending = config.copy(model = model, background = background, language = language)
        try { ContextCompat.startForegroundService(AppContext.app, Intent(AppContext.app, RealtimeService::class.java)) }
        catch (error: Exception) { RealtimeService.pending = null; VoicePresentation.end("Microphone could not start"); throw error }
    }
    actual fun end() {
        RealtimeService.pending = null
        AppContext.app.stopService(Intent(AppContext.app, RealtimeService::class.java))
        VoicePresentation.end("Conversation ended")
    }
    actual fun toggleMute() = RealtimeService.toggleMute()
    actual fun interrupt() = RealtimeService.interrupt()
}
