package online.luchik.helm.voice

import android.media.AudioFormat
import java.nio.ByteBuffer
import java.util.concurrent.locks.LockSupport

/** Feeds externally captured car PCM into WebRTC's 10 ms input callback. */
internal class ProjectedAudioInput(private val audio: VoiceAudio, private val onFailure: (String) -> Unit) {
    private val pcm = PcmFrameBuffer(6_400) // at most 200 ms at 16 kHz mono
    private var nextFrame = 0L
    @Volatile private var stopped = false
    private var formatFailed = false

    suspend fun start() {
        audio.onFailure(onFailure)
        audio.startCapture(16_000) { bytes -> synchronized(pcm) { if (!stopped) pcm.offer(bytes) } }
    }

    fun read(buffer: ByteBuffer, format: Int, channels: Int, rate: Int, muted: Boolean): Long {
        // When AudioRecord is disabled this WebRTC version does not pace its
        // callback. Without a clock it spins and sends seconds of audio at once.
        var now = System.nanoTime()
        if (nextFrame == 0L || now - nextFrame > 50_000_000) nextFrame = now
        while (!stopped && now < nextFrame) {
            LockSupport.parkNanos(nextFrame - now)
            now = System.nanoTime()
        }
        nextFrame += 10_000_000
        val valid = format == AudioFormat.ENCODING_PCM_16BIT && channels == 1 && rate == 16_000 && buffer.capacity() == 320
        if (!valid && !formatFailed) { formatFailed = true; onFailure("Car microphone format changed. End the call and retry.") }
        val bytes = synchronized(pcm) {
            if (valid) pcm.read(buffer.capacity(), muted || stopped) else ByteArray(buffer.capacity())
        }
        buffer.clear()
        buffer.put(bytes)
        buffer.rewind()
        return now
    }

    fun stop() {
        stopped = true
        audio.stop()
        synchronized(pcm) { pcm.clear() }
    }
}
