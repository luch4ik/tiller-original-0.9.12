package online.luchik.helm.voice

/**
 * The only part of a realtime call that cannot be shared: the microphone and the
 * speaker. The transport, the tool loop, the captions and the meters are all in
 * commonMain, so they compile and are tested on any host.
 *
 * Rates are never assumed. A lane declares its own in `session.created.audio`
 * (16 kHz in; 24 kHz out on Gemini and Qwen, 16 kHz out on ElevenLabs), and a
 * WebRTC lane is different again — so both ends take the rate they are told.
 */
interface VoiceAudio {
    /** An asynchronous route loss must end the call instead of sending silence forever. */
    fun onFailure(callback: (String) -> Unit) = Unit
    /** Capture mono PCM16 at [rateHz], handing each chunk to [onPcm]. */
    suspend fun startCapture(rateHz: Int, onPcm: (ByteArray) -> Unit)
    /** Prepare playout of mono PCM16 at [rateHz]. */
    suspend fun startPlayout(rateHz: Int)
    /** Queue one PCM16 chunk for playout. */
    fun play(pcm: ByteArray)
    /** Stop playout immediately — barge-in must not wait for the queue to drain. */
    fun clearPlayout()
    fun stop()
}

expect fun createVoiceAudio(): VoiceAudio

/** Used where a call can never start (desktop, tests); keeps the driver buildable. */
class SilentVoiceAudio : VoiceAudio {
    override suspend fun startCapture(rateHz: Int, onPcm: (ByteArray) -> Unit) {
        error("Audio capture is not available on this platform.")
    }
    override suspend fun startPlayout(rateHz: Int) = Unit
    override fun play(pcm: ByteArray) = Unit
    override fun clearPlayout() = Unit
    override fun stop() = Unit
}
