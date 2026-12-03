package online.luchik.helm.voice

/**
 * No socket-lane calls start on this platform: Android routes voice through its
 * own WebRTC service and desktop has none. The actual exists so the shared
 * driver compiles everywhere.
 */
actual fun createVoiceAudio(): VoiceAudio = SilentVoiceAudio()

internal actual fun wallClockMs(): Long = System.currentTimeMillis()
