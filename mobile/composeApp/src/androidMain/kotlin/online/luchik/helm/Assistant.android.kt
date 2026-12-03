package online.luchik.helm

import android.content.Intent
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import java.util.Locale

actual object AssistantPlatform {
    actual suspend fun releaseMicrophone() = withContext(Dispatchers.Main) {
        AppContext.app.stopService(Intent(AppContext.app, online.luchik.helm.assistant.WakeService::class.java))
        AppContext.app.stopService(Intent(AppContext.app, online.luchik.helm.assistant.RealtimeService::class.java))
        val released = withTimeoutOrNull(2500) {
            while (online.luchik.helm.assistant.WakeService.status != "off" || online.luchik.helm.assistant.RealtimeService.active) delay(40)
            true
        }
        check(released == true) { "The microphone is still busy. Stop background voice and try again." }
    }
    actual fun openRealtimeVoice(link: String) {
        AppContext.app.startActivity(Intent(AppContext.app, online.luchik.helm.assistant.RealtimeActivity::class.java)
            .putExtra("link", link).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
    private var engine: TextToSpeech? = null
    private var pending: CompletableDeferred<Unit>? = null
    actual suspend fun speak(text: String, language: String) = withContext(Dispatchers.Main) {
        stopSpeaking()
        val ready = CompletableDeferred<Int>()
        val tts = TextToSpeech(AppContext.app) { ready.complete(it) }
        engine = tts
        try {
            check(withTimeout(15_000) { ready.await() } == TextToSpeech.SUCCESS) { "System speech could not start." }
            check(tts.setLanguage(Locale.forLanguageTag(language)) >= TextToSpeech.LANG_AVAILABLE) { "Install a system voice for " + language + " in Android text-to-speech settings." }
            val done = CompletableDeferred<Unit>()
            pending = done
            tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(id: String?) {}
                override fun onDone(id: String?) { done.complete(Unit) }
                override fun onError(id: String?) { done.completeExceptionally(IllegalStateException("System speech playback failed.")) }
            })
            check(tts.speak(text.take(3800), TextToSpeech.QUEUE_FLUSH, null, "tiller-voice") == TextToSpeech.SUCCESS) { "System speech playback failed." }
            withTimeout(180_000) { done.await() }
        } finally { if (engine === tts) { engine = null; pending = null }; tts.stop(); tts.shutdown() }
    }
    actual fun stopSpeaking() { pending?.cancel(); pending = null; engine?.stop(); engine?.shutdown(); engine = null }
    actual fun openSettings() {
        AppContext.app.startActivity(Intent(AppContext.app, online.luchik.helm.assistant.WakeSetupActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}
