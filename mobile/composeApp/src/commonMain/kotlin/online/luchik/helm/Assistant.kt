package online.luchik.helm

/** Uses the system voice; availability depends on installed language voices. */
expect object AssistantPlatform {
    suspend fun speak(text: String, language: String)
    fun stopSpeaking()
    suspend fun releaseMicrophone()
    fun openSettings()
    fun openRealtimeVoice(link: String)
}

fun speechLanguage(text: String, preferred: String = "auto"): String = when {
    preferred != "auto" -> preferred
    text.any { it.code in 0x0590..0x05ff } -> "he"
    text.any { it.code in 0x0400..0x04ff } -> "ru"
    text.any { it.code in 0x0600..0x06ff } -> "ar"
    else -> "en"
}

/** Never submit silence; end an utterance after 1.2s silence or at 30s. */
class SpeechEndpoint {
    private var elapsed = 0
    private var voiced = 0
    private var silence = 0
    fun sample(level: Float, stepMs: Int = 100): Boolean {
        elapsed += stepMs
        if (level > 0.025f) { voiced += stepMs; silence = 0 } else silence += stepMs
        return elapsed >= 30_000 || (voiced >= 300 && silence >= 1200)
    }
    val heardSpeech get() = voiced >= 300
}
