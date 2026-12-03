@file:OptIn(kotlinx.cinterop.ExperimentalForeignApi::class)
package online.luchik.helm

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import platform.AVFAudio.*
import platform.darwin.NSObject

actual object AssistantPlatform {
    actual suspend fun releaseMicrophone() { stopSpeaking() }
    actual fun openRealtimeVoice(link: String) { openUrl(link) }
    private val synthesizer = AVSpeechSynthesizer()
    private var pending: CompletableDeferred<Unit>? = null
    private val delegate = object : NSObject(), AVSpeechSynthesizerDelegateProtocol {
        @kotlinx.cinterop.ObjCSignatureOverride
        override fun speechSynthesizer(synthesizer: AVSpeechSynthesizer, didFinishSpeechUtterance: AVSpeechUtterance) { pending?.complete(Unit) }
        @kotlinx.cinterop.ObjCSignatureOverride
        override fun speechSynthesizer(synthesizer: AVSpeechSynthesizer, didCancelSpeechUtterance: AVSpeechUtterance) { pending?.cancel() }
    }
    actual suspend fun speak(text: String, language: String) = withContext(Dispatchers.Main) {
        check(!VoicePresentation.state.value.active) { "End the voice call before reading a message aloud." }
        stopSpeaking()
        val voice = AVSpeechSynthesisVoice.voiceWithLanguage(language) ?: error("Install a system voice for " + language + " in iPhone Spoken Content settings.")
        val audio = AVAudioSession.sharedInstance()
        check(audio.setCategory(AVAudioSessionCategoryPlayback, error = null))
        check(audio.setActive(true, error = null))
        val done = CompletableDeferred<Unit>()
        pending = done
        synthesizer.delegate = delegate
        val utterance = AVSpeechUtterance.speechUtteranceWithString(text.take(3800))
        utterance.voice = voice
        try { synthesizer.speakUtterance(utterance); withTimeout(180_000) { done.await() } }
        finally { stopSpeaking(); audio.setActive(false, error = null) }
    }
    actual fun stopSpeaking() { pending?.cancel(); pending = null; synthesizer.stopSpeakingAtBoundary(AVSpeechBoundary.AVSpeechBoundaryImmediate) }
    actual fun openSettings() { openUrl("shortcuts://") }
}
