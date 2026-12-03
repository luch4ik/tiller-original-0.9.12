package online.luchik.helm.voice

import online.luchik.helm.CarAudio
import java.io.ByteArrayOutputStream
import kotlin.math.abs

/** Short dictation clips use the same head-unit microphone as live voice. */
internal class ProjectedClipRecorder(private val audio: CarAudio) {
    private val pcm = ByteArrayOutputStream()
    @Volatile private var recording = false
    @Volatile private var failed = false
    @Volatile var level = 0f
        private set

    fun start() {
        audio.onFailure { failed = true; recording = false; audio.stop() }
        recording = true
        try {
            audio.capture(16_000) { bytes ->
                synchronized(pcm) {
                    if (recording) {
                        // Bound memory even if a client forgets its recording timer.
                        check(pcm.size() + bytes.size <= 16_000 * 2 * 600) { "Recording limit reached" }
                        pcm.write(bytes)
                    }
                }
                var peak = 0
                for (i in 0 until bytes.size - 1 step 2) {
                    val sample = ((bytes[i].toInt() and 255) or (bytes[i + 1].toInt() shl 8)).toShort().toInt()
                    peak = maxOf(peak, abs(sample))
                }
                level = peak / 32768f
            }
        } catch (error: Exception) {
            failed = true
            recording = false
            audio.stop()
            throw error
        }
    }

    fun stop(): ByteArray? {
        recording = false
        audio.stop()
        level = 0f
        val bytes = synchronized(pcm) { pcm.toByteArray().also { pcm.reset() } }
        return bytes.takeIf { !failed && it.size >= 3_200 }?.let { pcmWave(it, 16_000) }
    }
}
