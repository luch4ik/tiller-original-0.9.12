package online.luchik.helm.voice

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Build
import androidx.core.content.ContextCompat
import kotlinx.coroutines.suspendCancellableCoroutine
import online.luchik.helm.AppContext
import online.luchik.helm.MediaHost
import online.luchik.helm.MediaLifecycle
import java.util.concurrent.LinkedBlockingQueue
import kotlin.coroutines.resume

/**
 * The microphone and the speaker on Android for the socket (bridge) lanes.
 *
 * Capture is an [AudioRecord] on `VOICE_COMMUNICATION` — the source that brings
 * the platform's echo canceller and noise suppressor with it, which a
 * speakerphone call needs. Playout is a streaming [AudioTrack] fed by its own
 * thread, so a slow write never stalls the socket reader, and a barge-in can
 * drop what is queued without waiting for it to drain.
 *
 * Rates always come from `session.created`; nothing here hardcodes one. Both
 * ends ask the driver for the lane's own rate, and capture emits 20 ms chunks.
 */
private class AndroidVoiceAudio : VoiceAudio {
    private val manager get() = AppContext.app.getSystemService(AudioManager::class.java)
    private var recorder: AudioRecord? = null
    @Volatile private var capturing = false
    private var captureThread: Thread? = null
    private var track: AudioTrack? = null
    private val queued = LinkedBlockingQueue<ByteArray>()
    @Volatile private var playing = false
    private var playThread: Thread? = null
    private var focus: AudioFocusRequest? = null
    private var ownsMode = false
    private var previousMode = AudioManager.MODE_NORMAL

    override suspend fun startCapture(rateHz: Int, onPcm: (ByteArray) -> Unit) {
        if (rateHz <= 0) error("A voice lane must declare its input rate.")
        check(awaitRecordPermission()) { "Allow microphone access in Android App permissions, then retry." }
        activate()
        val minimum = AudioRecord.getMinBufferSize(rateHz, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        check(minimum > 0) { "The microphone does not support ${rateHz} Hz mono capture." }
        // 20 ms at the lane's rate: small enough to pace evenly, large enough
        // that a chunk is never a handful of samples.
        val chunkSamples = (rateHz / 50).coerceAtLeast(1)
        val record = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            rateHz,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minimum, chunkSamples * 2 * 4),
        )
        check(record.state == AudioRecord.STATE_INITIALIZED) { "Microphone unavailable" }
        recorder = record
        capturing = true
        record.startRecording()
        captureThread = Thread({
            val bytes = ByteArray(chunkSamples * 2)
            try {
                while (capturing) {
                    var read = 0
                    while (read < bytes.size && capturing) {
                        val count = record.read(bytes, read, bytes.size - read)
                        if (count <= 0) break
                        read += count
                    }
                    if (read == bytes.size) onPcm(bytes.copyOf())
                }
            } catch (_: Throwable) {
                // A recorder stopped under a blocking read throws; teardown is
                // already in progress and there is nobody left to tell.
            }
        }, "tiller-voice-capture").apply { isDaemon = true; start() }
    }

    override suspend fun startPlayout(rateHz: Int) {
        if (rateHz <= 0) error("A voice lane must declare its output rate.")
        // A call outranks dictation, reading and TTS, exactly as on iOS.
        MediaLifecycle.backgrounded()
        check(awaitRecordPermission()) { "Allow microphone access in Android App permissions, then retry." }
        activate()
        val minimum = AudioTrack.getMinBufferSize(rateHz, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        check(minimum > 0) { "The speaker does not support ${rateHz} Hz mono playout." }
        val out = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build())
            .setAudioFormat(AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(rateHz)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build())
            .setTransferMode(AudioTrack.MODE_STREAM)
            // Room for a fifth of a second: enough that a scheduling hiccup does
            // not underrun, small enough that a barge-in is not audible after it.
            .setBufferSizeInBytes(maxOf(minimum, rateHz * 2 / 5))
            .build()
        check(out.state == AudioTrack.STATE_INITIALIZED) { "Speaker unavailable" }
        track = out
        playing = true
        out.play()
        playThread = Thread({
            try {
                while (playing) {
                    val pcm = queued.take()
                    if (!playing) break
                    var offset = 0
                    while (offset < pcm.size && playing) {
                        val written = out.write(pcm, offset, pcm.size - offset)
                        if (written <= 0) break
                        offset += written
                    }
                }
            } catch (_: InterruptedException) {
                // stop() wakes the watcher; the call is over.
            } catch (_: Throwable) {
                // A track released under a write returns an error, not a crash.
            }
        }, "tiller-voice-playout").apply { isDaemon = true; start() }
    }

    override fun play(pcm: ByteArray) {
        if (pcm.isEmpty() || !playing) return
        // A stalled speaker must not grow an unbounded queue behind it.
        while (queued.size > 50) queued.poll()
        queued.offer(pcm)
    }

    /** Barge-in must not wait for the queue to drain. */
    override fun clearPlayout() {
        queued.clear()
        val out = track ?: return
        runCatching {
            out.pause()
            out.flush()
            if (playing) out.play()
        }
    }

    override fun stop() {
        capturing = false
        recorder?.let {
            runCatching { it.stop() }
            runCatching { it.release() }
        }
        recorder = null
        captureThread = null
        playing = false
        playThread?.interrupt()
        playThread = null
        queued.clear()
        track?.let {
            runCatching { it.pause() }
            runCatching { it.flush() }
            runCatching { it.release() }
        }
        track = null
        releaseAudio()
    }

    private fun activate() {
        val audio = manager
        if (focus == null) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build())
                // Transient losses and ducking must not end a call; only the
                // next call intent matters, and that is the user's decision.
                .setOnAudioFocusChangeListener { }
                .build()
            runCatching { audio.requestAudioFocus(request) }
            focus = request
        }
        if (!ownsMode) {
            previousMode = audio.mode
            runCatching { audio.mode = AudioManager.MODE_IN_COMMUNICATION }
            ownsMode = true
        }
        // A phone call through the speaker, not the earpiece.
        if (Build.VERSION.SDK_INT >= 31) {
            val speaker = audio.availableCommunicationDevices
                .firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            if (speaker != null) runCatching { audio.setCommunicationDevice(speaker) }
        } else {
            @Suppress("DEPRECATION")
            runCatching { audio.isSpeakerphoneOn = true }
        }
    }

    private fun releaseAudio() {
        val audio = manager
        if (Build.VERSION.SDK_INT >= 31) {
            runCatching { audio.clearCommunicationDevice() }
        } else {
            @Suppress("DEPRECATION")
            runCatching { audio.isSpeakerphoneOn = false }
        }
        if (ownsMode) {
            runCatching { audio.mode = previousMode }
            ownsMode = false
        }
        focus?.let { runCatching { audio.abandonAudioFocusRequest(it) } }
        focus = null
    }

    /**
     * The socket call path does not pass through `RealtimeVoice.start`, which is
     * where the WebRTC lane asks for the microphone. Ask here, on the same
     * activity-scoped launcher, so both lanes see one permission flow.
     */
    private suspend fun awaitRecordPermission(): Boolean {
        if (ContextCompat.checkSelfPermission(AppContext.app, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            return true
        }
        val results = suspendCancellableCoroutine<Map<String, Boolean>> { continuation ->
            MediaHost.askPermissions(arrayOf(Manifest.permission.RECORD_AUDIO)) { granted ->
                if (continuation.isActive) continuation.resume(granted)
            }
        }
        return results[Manifest.permission.RECORD_AUDIO] == true
    }
}

actual fun createVoiceAudio(): VoiceAudio = online.luchik.helm.CarHostState.createAudio() ?: AndroidVoiceAudio()

internal actual fun wallClockMs(): Long = System.currentTimeMillis()
