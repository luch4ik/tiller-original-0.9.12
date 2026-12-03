package online.luchik.helm

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.*
import kotlin.math.pow
import kotlin.math.sqrt

data class VoiceCaption(val id: String, val speaker: String, val text: String, val complete: Boolean = false, val interrupted: Boolean = false)
data class VoiceSnapshot(val active: Boolean = false, val phase: String = "Ready", val muted: Boolean = false,
    val captions: List<VoiceCaption> = emptyList(), val thread: String? = null, val responding: Boolean = false,
    /** Workspace tool calls in flight, and the assistant's latest progress note while one runs. */
    val working: Int = 0, val progress: String? = null)
data class VoiceMeter(val input: Float = 0f, val output: Float = 0f, val brightness: Float = 0f, val low: Float = 0f, val mid: Float = 0f, val high: Float = 0f,
    val inputLow: Float = 0f, val inputMid: Float = 0f, val inputHigh: Float = 0f)

/** In-memory UI projection only. Never persist partial transcripts or PCM. */
object VoicePresentation {
    val expandRequested = MutableStateFlow(false)
    val foreground = MutableStateFlow(true)
    private val mutable = MutableStateFlow(VoiceSnapshot())
    val state = mutable.asStateFlow()
    val meter = MutableStateFlow(VoiceMeter())
    /** Wall-clock millis of the last barge-in; the orb snaps once and settles. */
    val interruptedAt = MutableStateFlow(0L)
    fun interrupted(now: Long) { interruptedAt.value = now }
    fun begin(thread: String?) { mutable.value = VoiceSnapshot(active = true, phase = "Connecting…", thread = thread); meter.value = VoiceMeter(); interruptedAt.value = 0L }
    fun phase(value: String) { mutable.value = mutable.value.copy(phase = value) }
    fun mute(value: Boolean) { mutable.value = mutable.value.copy(muted = value) }
    /** A workspace tool call started (+1) or finished (-1); its progress notes ride along while one runs. */
    fun working(delta: Int) {
        val count = (mutable.value.working + delta).coerceAtLeast(0)
        mutable.value = mutable.value.copy(working = count, progress = if (count == 0) null else mutable.value.progress)
    }
    fun progress(note: String) { if (mutable.value.working > 0) mutable.value = mutable.value.copy(progress = note) }
    fun end(message: String) { mutable.value = mutable.value.copy(active = false, phase = message, muted = false, responding = false, working = 0, progress = null); meter.value = VoiceMeter() }
    fun clear() { mutable.value = VoiceSnapshot(); meter.value = VoiceMeter() }
    fun event(event: JsonObject) { mutable.value = reduceVoiceEvent(mutable.value, event) }
}

fun reduceVoiceEvent(state: VoiceSnapshot, event: JsonObject): VoiceSnapshot {
    fun value(key: String) = (event[key] as? JsonPrimitive)?.contentOrNull
    val type = value("type") ?: return state
    val resting = if (state.muted) "Muted" else "Listening"
    when (type) {
        "session.created" -> return state.copy(phase = resting)
        "response.created" -> return state.copy(phase = "Thinking", responding = true)
        "response.done" -> return state.copy(responding = false, phase = if (state.phase == "Thinking") resting else state.phase)
        "input_audio_buffer.speech_started" -> return state.copy(phase = resting, captions = state.captions.map {
            if (it.speaker == "Tiller" && !it.complete) it.copy(complete = true, interrupted = true) else it
        })
        "input_audio_buffer.speech_stopped" -> return state.copy(phase = "Thinking")
        "output_audio_buffer.started" -> return state.copy(phase = "Speaking")
        "output_audio_buffer.stopped", "output_audio_buffer.cleared" -> return state.copy(phase = resting)
    }
    val input = type.startsWith("conversation.item.input_audio_transcription.")
    val output = type.startsWith("response.output_audio_transcript.") || type.startsWith("response.audio_transcript.")
    if (!input && !output) return state
    val complete = type.endsWith(".completed") || type.endsWith(".done")
    val text = if (complete) value("transcript") ?: value("delta") else value("delta")
    if (text == null) return state
    val id = (if (input) "you:" else "ai:") + (value("item_id") ?: value("response_id") ?: return state)
    val previous = state.captions.find { it.id == id }
    if (previous?.interrupted == true || (previous?.complete == true && !complete)) return state
    val caption = VoiceCaption(id, if (input) "You" else "Tiller", (if (complete) text else previous?.text.orEmpty() + text).takeLast(8000), complete)
    return state.copy(captions = (if (previous == null) state.captions + caption else state.captions.map { if (it.id == id) caption else it }).takeLast(24))
}

/**
 * Phase → dot-orb behaviour. Interruption is a short snap the orb resolves itself; a
 * workspace tool call in flight shows as Working unless Tiller is speaking over it.
 */
fun orbStateOf(state: VoiceSnapshot, interrupted: Boolean = false): online.luchik.helm.voice.OrbState = when {
    !state.active -> online.luchik.helm.voice.OrbState.Idle
    interrupted -> online.luchik.helm.voice.OrbState.Interrupted
    state.phase == "Connecting…" -> online.luchik.helm.voice.OrbState.Connecting
    state.phase == "Speaking" -> online.luchik.helm.voice.OrbState.Speaking
    state.working > 0 -> online.luchik.helm.voice.OrbState.Working
    state.phase == "Thinking" || state.phase.startsWith("Workspace") -> online.luchik.helm.voice.OrbState.Thinking
    else -> online.luchik.helm.voice.OrbState.Listening
}

/**
 * Three coarse bands from 16-bit PCM without an FFT: a one-pole low-pass at
 * about 250 Hz gives the swell band, the first difference gives sibilance, the
 * remainder is speech articulation. Returned as 0..1 energies.
 */
fun pcmVoiceBands(pcm: ByteArray, sampleRate: Int): Triple<Float, Float, Float> {
    val count = pcm.size / 2
    if (count < 8 || sampleRate <= 0) return Triple(0f, 0f, 0f)
    val alpha = (2.0 * kotlin.math.PI * 250.0 / sampleRate).let { it / (it + 1.0) }.toFloat()
    var lp = 0f; var previous = 0f
    var low = 0.0; var high = 0.0; var total = 0.0
    for (i in 0 until count) {
        val sample = ((pcm[i * 2].toInt() and 255) or (pcm[i * 2 + 1].toInt() shl 8)).toShort().toFloat() / 32768f
        lp += alpha * (sample - lp)
        val diff = sample - previous
        previous = sample
        low += lp * lp; high += diff * diff * 0.25; total += sample * sample
    }
    val rmsLow = sqrt(low / count).toFloat(); val rmsHigh = sqrt(high / count).toFloat(); val rms = sqrt(total / count).toFloat()
    val mid = (rms - rmsLow * 0.7f - rmsHigh * 0.5f).coerceAtLeast(0f)
    return Triple((rmsLow * 5f).coerceIn(0f, 1f), (mid * 5f).coerceIn(0f, 1f), (rmsHigh * 6f).coerceIn(0f, 1f))
}

/** Loudness + zero-crossing brightness proxy; not pitch/emotion recognition. */
fun pcmVoiceMeter(pcm: ByteArray): Pair<Float, Float> {
    if (pcm.size < 4) return 0f to 0f
    var energy = 0.0; var crossings = 0; var previous = 0
    val count = pcm.size / 2
    for (i in 0 until count) {
        val sample = ((pcm[i * 2].toInt() and 255) or (pcm[i * 2 + 1].toInt() shl 8)).toShort().toInt()
        energy += sample.toDouble() * sample
        if (i > 0 && (sample >= 0) != (previous >= 0)) crossings++
        previous = sample
    }
    val rms = (sqrt(energy / count) / 32768).toFloat()
    // Soft knee: silence gates to 0, ordinary speech lands mid-scale, a raised voice pins 1.
    val level = if (rms < .002f) 0f else ((rms - .002f) * 4.5).pow(.85).toFloat().coerceIn(0f, 1f)
    return level to if (rms < .002f) 0f else (crossings.toFloat() / count * 4).coerceIn(0f, 1f)
}

expect object RealtimeVoice {
    val supported: Boolean
    /** An explicitly opted-in Android service can outlive its Compose host. */
    val backgroundActive: Boolean
    /**
     * The `modelDetails[].transport` values this platform can actually open.
     * The catalogue offers both — eight WebRTC lanes and four bridge ones — and a
     * picker that lists a lane the platform cannot connect to is a call that
     * always fails, so the choice is filtered by this rather than by model id.
     */
    val transports: Set<String>
    suspend fun start(link: String, model: String, language: String, background: Boolean)
    fun end()
    fun toggleMute()
    fun interrupt()
}

/** Bearer renewal is deliberately absent: the stable pairing identifies the workspace. */
fun voiceSessionStopReason(base: String, pairing: String?, currentBase: String?, currentPairing: String?,
    background: Boolean, locked: Boolean): String? = when {
    pairing.isNullOrBlank() || pairing != currentPairing || base.trimEnd('/') != currentBase?.trimEnd('/') -> "Voice stopped: workspace changed"
    locked && !background -> "Voice stopped: phone locked"
    else -> null
}
