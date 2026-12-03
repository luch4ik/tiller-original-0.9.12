package online.luchik.helm

actual object RealtimeVoice {
    actual val backgroundActive = false
    actual val supported = false
    actual val transports = emptySet<String>()
    actual suspend fun start(link: String, model: String, language: String, background: Boolean) { error("Use web chat for realtime voice on this platform.") }
    actual fun end() {}
    actual fun toggleMute() {}
    actual fun interrupt() {}
}
