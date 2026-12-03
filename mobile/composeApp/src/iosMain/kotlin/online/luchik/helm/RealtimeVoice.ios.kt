package online.luchik.helm

/**
 * The WebRTC lanes still hand off to the browser on this platform (the
 * `WebRTC-SDK` pod is not wired), but the four bridge lanes are native. They are
 * opened by `VoiceSocketCall`, which needs no platform code beyond the audio:
 * the socket, the protocol and the tool loop are all in commonMain.
 */
actual object RealtimeVoice {
    actual val backgroundActive = false
    actual val supported = true
    actual val transports = setOf("websocket")
    actual suspend fun start(link: String, model: String, language: String, background: Boolean) {
        // Reached only for a `webrtc` lane, which `transports` above already keeps
        // out of the picker -- so this is the shape of a bug, not a normal path.
        error("Realtime voice on $model needs the WebRTC transport, which this build does not have.")
    }
    actual fun end() {}
    actual fun toggleMute() {}
    actual fun interrupt() {}
}
