package online.luchik.helm.assistant

import android.app.*
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.os.*
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.*
import online.luchik.helm.*

/** Explicit foreground opt-in only. Not boot-started or a hardware hotword service. */
class WakeService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var work: Job? = null
    private var wakeLock: PowerManager.WakeLock? = null
    companion object {
        @Volatile var status = "off"
            private set
        @Volatile var lastResult = "Not started"
            private set
        private const val CHANNEL = "tiller-wake"
        private const val ID = 7302
    }
    override fun onBind(intent: Intent?) = null
    override fun onCreate() {
        super.onCreate(); AppContext.ensure(this)
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            // MIN: an ongoing card the owner started, not news. Android lowers an existing channel
            // to this unless the owner already changed it.
            NotificationChannel(CHANNEL, "Local wake and clap listener", NotificationManager.IMPORTANCE_MIN))
    }
    private fun notification(message: String): Notification {
        val stop = PendingIntent.getService(this, 1, Intent(this, WakeService::class.java).setAction("stop"), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val open = PendingIntent.getActivity(this, 2, Intent(this, WakeSetupActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CHANNEL).setSmallIcon(online.luchik.helm.R.drawable.ic_stat_tiller)
            .setContentTitle("Tiller · local sound controls").setContentText(message)
            .setOngoing(true).setOnlyAlertOnce(true).setContentIntent(open)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .addAction(0, "Stop listening", stop).build()
    }
    private fun update(message: String) {
        status = message
        getSystemService(NotificationManager::class.java).notify(ID, notification(message))
    }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop") { stopSelf(); return START_NOT_STICKY }
        if (work?.isActive == true) return START_NOT_STICKY
        val settings = AmbientPreferences.load(this)
        if ((!settings.wakeEnabled && !settings.clapEnabled) ||
            (settings.wakeEnabled && WakeTemplates.load(this).size != 3) ||
            (settings.clapEnabled && settings.lights.isEmpty())) {
            lastResult = "Finish wake phrase or lighting setup before starting the listener."
            stopSelf(); return START_NOT_STICKY
        }
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(ID, notification("Starting local listener"), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            else startForeground(ID, notification("Starting local listener"))
            wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tiller:wake-phrase").apply { acquire((settings.minutes + 1) * 60_000L) }
        } catch (_: Exception) { stopSelf(); return START_NOT_STICKY }
        work = scope.launch {
            try {
                val finished = withTimeoutOrNull(settings.minutes * 60_000L) { listen(settings); true }
                if (finished == null) lastResult = "${settings.minutes}-minute listening session ended. Enable again to continue."
            }
            catch (_: TimeoutCancellationException) { lastResult = "Voice request timed out. Check the conversation in Tiller before trying again." }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) {
                // Keep diagnostics credential- and transcript-free.
                android.util.Log.w("TillerWake", "Listener stopped: " + error.javaClass.simpleName)
                lastResult = "Listener stopped after an audio or connection error. Check permissions and connection, then enable again."
            }
            finally { stopSelf() }
        }
        return START_NOT_STICKY
    }
    private suspend fun listen(settings: AmbientConfig) {
        val templates = if (settings.wakeEnabled) WakeTemplates.load(this) else emptyList()
        fun canListen(): Boolean {
            val audio = getSystemService(AudioManager::class.java)
            return audio.mode == AudioManager.MODE_NORMAL && !audio.isMusicActive && !VoicePresentation.state.value.active
        }
        try {
            while (currentCoroutineContext().isActive) {
                update(if (settings.clapEnabled) "Listening locally · double clap for selected lights" else "Listening locally · say your trained phrase")
                if (!canListen()) {
                    update("Paused during calls, music or realtime voice"); delay(1000); continue
                }
                val trigger = WakeAudio.awaitTrigger(templates, settings.clapEnabled, ::canListen) ?: continue
                if (trigger == WakeTrigger.DoubleClap) {
                    update("Double clap detected · checking selected lights")
                    lastResult = try { ClapLights.turnOff(this@WakeService, settings) }
                    catch (_: TimeoutCancellationException) { "Lights-off timed out. Check the app; no automatic retry." }
                    catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { "Lights-off not confirmed. Check the app; no automatic retry." }
                    update(lastResult)
                    delay(8000)
                    continue
                }
                update("Phrase detected")
                if (locked()) AssistantPlatform.speak("Unlock your phone to talk to Tiller.", "en")
                else WakeRequest.run(this, ::update)
                delay(1500)
            }
        } finally { WakeRequest.clearConversation() }
    }
    private fun locked() = getSystemService(KeyguardManager::class.java).isDeviceLocked
    override fun onDestroy() {
        scope.cancel(); AssistantPlatform.stopSpeaking()
        if (wakeLock?.isHeld == true) wakeLock?.release()
        wakeLock = null; status = "off"; stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
