package online.luchik.helm.car

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.google.android.gms.car.CarAudioManager
import com.google.android.gms.car.CarAudioRecord
import online.luchik.helm.AppContext
import online.luchik.helm.CarAudio
import online.luchik.helm.voice.StreamingPcmResampler
import online.luchik.helm.voice.VoiceAudio
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicBoolean

/** Head-unit microphone; speech playout through Android Auto's media audio route. */
internal class CarVoiceAudio(private val car: CarAudioManager, private val connected: () -> Boolean) : CarAudio {
    private val manager = AppContext.app.getSystemService(AudioManager::class.java)
    private val handler = Handler(Looper.getMainLooper())
    private var failure: (String) -> Unit = {}
    private val failed = AtomicBoolean(false)
    private var record: CarAudioRecord? = null
    private var captureThread: Thread? = null
    @Volatile private var capturing = false
    private var track: AudioTrack? = null
    private var playThread: Thread? = null
    @Volatile private var playing = false
    private val queued = LinkedBlockingQueue<Pair<Long, ByteArray>>(50)
    @Volatile private var playbackGeneration = 0L
    private var focus: AudioFocusRequest? = null

    override fun onFailure(callback: (String) -> Unit) { failure = callback }

    override suspend fun startCapture(rateHz: Int, onPcm: (ByteArray) -> Unit) = capture(rateHz, onPcm)

    override fun capture(rateHz: Int, onPcm: (ByteArray) -> Unit) {
        check(!capturing && connected()) { "Car microphone disconnected" }
        check(ContextCompat.checkSelfPermission(AppContext.app, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            "Open Tiller on your phone and allow microphone access, then retry."
        }
        activate()
        // The projection SDK's voice-input stream is 0, configuration 0. Check
        // the actual negotiated format; never silently use the phone recorder.
        check(car.isAudioRecordStreamSupported(0)) { "The head unit has no voice microphone" }
        val config = car.getAudioRecordConfigurations(0).firstOrNull() ?: error("No car microphone format")
        Log.i("TillerCarAudio", "Capture format=$config requestedRate=$rateHz")
        check(config.audioFormat == AudioFormat.ENCODING_PCM_16BIT && config.channelConfig == AudioFormat.CHANNEL_IN_MONO) {
            "Unsupported car microphone format"
        }
        val converter = StreamingPcmResampler(config.sampleRate, rateHz)
        val minimum = car.getAudioRecordMinBufferSize(0, 0)
        val chunk = config.sampleRate / 50 * 2
        val input = car.createCarAudioRecord(0, 0, maxOf(minimum, chunk * 4))
        record = input
        try { input.startRecording() } catch (error: Exception) { stop(); throw error }
        capturing = true
        captureThread = Thread({
            val buffer = ByteArray(chunk)
            try {
                while (capturing) {
                    check(connected())
                    val count = input.read(buffer, 0, buffer.size)
                    check(count > 0) { "Car microphone ended" }
                    val pcm = converter.convert(buffer.copyOf(count))
                    if (capturing && pcm.isNotEmpty()) onPcm(pcm)
                }
            } catch (_: Exception) { if (capturing) fail("Car microphone disconnected. Reconnect Android Auto and retry.") }
        }, "tiller-car-mic").apply { isDaemon = true; start() }
    }

    override suspend fun startPlayout(rateHz: Int) {
        check(!playing && connected()) { "Car audio disconnected" }
        activate()
        val minimum = AudioTrack.getMinBufferSize(rateHz, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        check(minimum > 0) { "Unsupported speech rate" }
        val output = AudioTrack.Builder().setAudioAttributes(attributes())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(rateHz).setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setTransferMode(AudioTrack.MODE_STREAM).setBufferSizeInBytes(maxOf(minimum, rateHz * 2 / 5)).build()
        track = output
        check(output.state == AudioTrack.STATE_INITIALIZED) { "Car speaker unavailable" }
        output.play()
        playing = true
        playThread = Thread({
            try {
                while (playing) {
                    val (generation, pcm) = queued.take()
                    var offset = 0
                    while (playing && generation == playbackGeneration && offset < pcm.size) {
                        val count = output.write(pcm, offset, minOf(pcm.size - offset, rateHz / 50 * 2))
                        check(count > 0)
                        offset += count
                    }
                }
            } catch (_: InterruptedException) { /* stop wakes the queue */ }
            catch (_: Exception) { if (playing) fail("Car audio disconnected. Reconnect Android Auto and retry.") }
        }, "tiller-car-speech").apply { isDaemon = true; start() }
    }

    override fun play(pcm: ByteArray) {
        if (!playing || pcm.isEmpty()) return
        val entry = playbackGeneration to pcm.copyOf()
        if (!queued.offer(entry)) { queued.poll(); queued.offer(entry) }
    }

    override fun clearPlayout() {
        playbackGeneration++
        queued.clear()
        track?.let { runCatching { it.pause(); it.flush(); if (playing) it.play() } }
    }

    private fun activate() {
        if (focus != null) return
        check(connected()) { "Android Auto disconnected" }
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attributes()).setOnAudioFocusChangeListener({ change ->
                if (change == AudioManager.AUDIOFOCUS_LOSS) fail("Voice interrupted by another audio session")
            }, handler).build()
        check(manager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) { "Car audio is busy" }
        focus = request
        // Do not enter MODE_IN_COMMUNICATION or select the phone speaker: those
        // settings can take output away from Android Auto's projected audio.
    }

    private fun fail(reason: String) {
        if (failed.compareAndSet(false, true)) handler.post { failure(reason) }
    }

    override fun stop() {
        capturing = false
        // Join the capture thread before releasing the record: releasing underneath an in-flight
        // CarAudioRecord.read() races the native buffer (the SDK does no locking of its own).
        captureThread?.let { runCatching { it.interrupt(); it.join(500) } }
        captureThread = null
        record?.let { runCatching { it.stop() }; runCatching { it.release() } }
        record = null
        playing = false
        playbackGeneration++
        queued.clear()
        playThread?.interrupt(); playThread = null
        track?.let { runCatching { it.pause(); it.flush() }; runCatching { it.release() } }
        track = null
        focus?.let { runCatching { manager.abandonAudioFocusRequest(it) } }
        focus = null
    }

    companion object {
        fun attributes(): AudioAttributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    }
}
