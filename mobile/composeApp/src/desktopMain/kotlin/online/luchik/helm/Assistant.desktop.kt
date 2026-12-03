package online.luchik.helm

actual object AssistantPlatform {
    actual suspend fun releaseMicrophone() = Unit
    actual fun openRealtimeVoice(link: String) { openUrl(link) }
    actual suspend fun speak(text: String, language: String) { error("Speech playback is available in the phone app.") }
    actual fun stopSpeaking() {}
    actual fun openSettings() {}
}
