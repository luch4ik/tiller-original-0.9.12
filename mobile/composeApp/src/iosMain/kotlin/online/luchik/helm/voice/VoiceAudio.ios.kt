package online.luchik.helm.voice

import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.get
import kotlinx.cinterop.set
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import platform.AVFAudio.AVAudioEngine
import platform.AVFAudio.AVAudioFormat
import platform.AVFAudio.AVAudioPlayerNode
import platform.AVFAudio.AVAudioPCMBuffer
import platform.AVFAudio.AVAudioSession
import platform.AVFAudio.AVAudioSessionCategoryOptionDefaultToSpeaker
import platform.AVFAudio.AVAudioSessionCategoryPlayAndRecord
import platform.AVFAudio.AVAudioSessionModeVoiceChat
import platform.AVFAudio.AVAudioPCMFormatFloat32
import platform.AVFAudio.setActive
import platform.Foundation.NSDate
import platform.Foundation.timeIntervalSince1970

/**
 * The microphone and the speaker on iOS.
 *
 * Capture taps the input node in its own hardware format (float, 44.1 or 48 kHz)
 * and converts to the lane's rate with a plain linear resample rather than
 * AVAudioConverter. Playout converts the wire's PCM16 to the non-interleaved
 * float format supported by AVAudioPlayerNode, at the lane's declared rate.
 *
 * Rates always come from `session.created`; nothing on this platform hardcodes
 * one. A lane declaring 24 kHz and one declaring 16 kHz are both simply obeyed.
 */
@OptIn(ExperimentalForeignApi::class)
private class IosVoiceAudio : VoiceAudio {
    private val engine = AVAudioEngine()
    private var player: AVAudioPlayerNode? = null
    private var outFormat: AVAudioFormat? = null
    private var captureRate = 0
    private var running = false
    private var tapped = false
    private var sessionActive = false

    /** Emit in whole milliseconds so the driver's pacing matches the lane's clock. */
    private var pending = ShortArray(0)

    override suspend fun startCapture(rateHz: Int, onPcm: (ByteArray) -> Unit) {
        if (rateHz <= 0) error("A voice lane must declare its input rate.")
        captureRate = rateHz
        setAudioSession()
        val input = engine.inputNode
        // The node reports its own hardware format. `AVAudioSession.sampleRate`
        // would be a second opinion, but it is another ObjC category member the
        // binding does not expose, so the node is the only source here.
        val format = input.outputFormatForBus(0u)
        val sourceRate = format?.sampleRate ?: 0.0
        if (sourceRate <= 0.0) error("The microphone reported no sample rate.")
        val ratio = sourceRate / rateHz
        // 20 ms at the lane's rate: small enough to pace evenly, large enough
        // that a chunk is never a handful of samples.
        val chunk = (rateHz / 50).coerceAtLeast(1)
        try {
            input.installTapOnBus(
                bus = 0u,
                bufferSize = 4096u,
                format = format,
            ) { buffer, _ ->
                if (buffer == null) return@installTapOnBus
                val channels = buffer.floatChannelData ?: return@installTapOnBus
                val samples = channels[0] ?: return@installTapOnBus
                val frames = buffer.frameLength.toInt()
                if (frames <= 0) return@installTapOnBus
                val floats = FloatArray(frames)
                for (i in 0 until frames) floats[i] = samples[i]
                val produced = resampleToPcm16(floats, ratio)
                pending = pending + produced
                var offset = 0
                while (pending.size - offset >= chunk) {
                    val slice = ShortArray(chunk)
                    for (i in 0 until chunk) slice[i] = pending[offset + i]
                    onPcm(slice.toPcmBytes())
                    offset += chunk
                }
                pending = if (offset == 0) pending else pending.copyOfRange(offset, pending.size)
            }
            tapped = true
            start()
        } catch (failure: Throwable) {
            // A tap that was never installed would otherwise be stopped as if it
            // had been, and the next call would double-tap the same node.
            if (tapped) { input.removeTapOnBus(0u); tapped = false }
            throw failure
        }
    }

    override suspend fun startPlayout(rateHz: Int) {
        if (rateHz <= 0) error("A voice lane must declare its output rate.")
        online.luchik.helm.MediaLifecycle.backgrounded()
        val allowed = suspendCancellableCoroutine<Boolean> { continuation ->
            AVAudioSession.sharedInstance().requestRecordPermission { granted ->
                if (continuation.isActive) continuation.resume(granted)
            }
        }
        check(allowed) { "Allow microphone access in Settings to use voice." }
        setAudioSession()
        val format = AVAudioFormat(
            commonFormat = AVAudioPCMFormatFloat32,
            sampleRate = rateHz.toDouble(),
            channels = 1u,
            interleaved = false,
        ) ?: error("Could not open a ${rateHz} Hz playout format.")
        outFormat = format
        if (player == null) {
            val node = AVAudioPlayerNode()
            engine.attachNode(node)
            engine.connect(node, to = engine.mainMixerNode, format = format)
            player = node
        }
        // Capture installs its tap before starting the engine and player.
    }

    override fun play(pcm: ByteArray) {
        val node = player ?: return
        val format = outFormat ?: return
        val samples = pcm.toPcmShorts()
        if (samples.isEmpty()) return
        val buffer = AVAudioPCMBuffer(pCMFormat = format, frameCapacity = samples.size.toUInt())
            ?: return
        val channels = buffer.floatChannelData ?: return
        val target = channels[0] ?: return
        for (i in samples.indices) target[i] = samples[i] / 32768f
        buffer.frameLength = samples.size.toUInt()
        node.scheduleBuffer(buffer, completionHandler = null)
        if (!node.isPlaying()) node.play()
    }

    /** Barge-in must not wait for the queue to drain, so the node is restarted. */
    override fun clearPlayout() {
        val node = player ?: return
        node.stop()
        if (running) node.play()
    }

    override fun stop() {
        running = false
        player?.stop()
        if (tapped) {
            engine.inputNode.removeTapOnBus(0u)
            tapped = false
        }
        runCatching { engine.stop() }
        pending = ShortArray(0)
        if (sessionActive) {
            AVAudioSession.sharedInstance().setActive(false, error = null)
            sessionActive = false
        }
    }

    private fun start() {
        if (running) return
        engine.prepare()
        check(engine.startAndReturnError(null)) { "Could not start microphone audio." }
        running = true
        player?.play()
    }

    /**
     * `.playAndRecord` with `.voiceChat` is what gives a call echo cancellation
     * and routes to the receiver the way a phone call does.
     *
     * Category methods such as setActive are Kotlin/Native extension imports.
     */
    private fun setAudioSession() {
        if (sessionActive) return
        val session = AVAudioSession.sharedInstance()
        check(session.setCategory(
            category = AVAudioSessionCategoryPlayAndRecord,
            mode = AVAudioSessionModeVoiceChat,
            options = AVAudioSessionCategoryOptionDefaultToSpeaker,
            error = null,
        )) { "Could not configure voice audio." }
        check(session.setActive(true, error = null)) { "Could not activate voice audio." }
        sessionActive = true
    }
}

actual fun createVoiceAudio(): VoiceAudio = IosVoiceAudio()

internal actual fun wallClockMs(): Long = (NSDate().timeIntervalSince1970 * 1000.0).toLong()
