package online.luchik.helm.assistant

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import java.nio.ByteBuffer
import java.nio.ByteOrder

internal enum class WakeTrigger { Phrase, DoubleClap }

internal object WakeAudio {
    private val lock = Mutex()
    /** Keep one recorder open until a match: no two-second microphone gaps. */
    @SuppressLint("MissingPermission")
    suspend fun awaitTrigger(templates: List<List<FloatArray>>, claps: Boolean, canListen: () -> Boolean): WakeTrigger? = lock.withLock {
        withContext(Dispatchers.IO) {
            val minimum = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            check(minimum > 0)
            val recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, 16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, 16000))
            val window = ShortArray(64000); val frame = ShortArray(320)
            val clapDetector = online.luchik.helm.DoubleClapDetector()
            var filled = 0; var sinceCheck = 0
            try {
                check(recorder.state == AudioRecord.STATE_INITIALIZED) { "Microphone unavailable" }
                recorder.startRecording()
                while (true) {
                    ensureActive()
                    if (!canListen()) return@withContext null
                    val count = recorder.read(frame, 0, frame.size, AudioRecord.READ_NON_BLOCKING)
                    check(count >= 0) { "Microphone interrupted" }
                    if (count == 0) { delay(10); continue }
                    if (claps && clapDetector.process(frame, count)) return@withContext WakeTrigger.DoubleClap
                    if (filled + count > window.size) {
                        window.copyInto(window, 0, count, filled); filled -= count
                    }
                    frame.copyInto(window, filled, 0, count); filled += count; sinceCheck += count
                    if (templates.isNotEmpty() && filled >= 16000 && sinceCheck >= 4000) {
                        sinceCheck = 0
                        val candidate = window.copyOf(filled)
                        val matched = online.luchik.helm.WakePhrase.matches(online.luchik.helm.WakePhrase.features(candidate), templates)
                        candidate.fill(0)
                        if (matched) return@withContext WakeTrigger.Phrase
                    }
                }
                @Suppress("UNREACHABLE_CODE") null
            } finally { window.fill(0); frame.fill(0); runCatching { recorder.stop() }; recorder.release() }
        }
    }
    /** Bounded RAM-only capture. Cancellation releases the microphone within one frame. */
    @SuppressLint("MissingPermission")
    suspend fun capture(maxMs: Int = 4000, endpoint: Boolean = false): ShortArray = lock.withLock {
        withContext(Dispatchers.IO) {
            val minimum = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            check(minimum > 0) { "Microphone format unavailable" }
            val recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, 16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, 6400))
            try {
                check(recorder.state == AudioRecord.STATE_INITIALIZED) { "Microphone unavailable" }
                recorder.startRecording()
                val output = ShortArray(16 * maxMs); var size = 0; var voiced = 0; var quiet = 0
                val frame = ShortArray(320)
                while (size < output.size) {
                    ensureActive()
                    val count = recorder.read(frame, 0, minOf(frame.size, output.size - size), AudioRecord.READ_NON_BLOCKING)
                    check(count >= 0) { "Microphone interrupted" }
                    if (count == 0) { delay(10); continue }
                    frame.copyInto(output, size, 0, count); size += count
                    val rms = kotlin.math.sqrt((0 until count).sumOf { frame[it].toDouble() * frame[it] } / count) / 32768
                    if (rms > .02) { voiced += count; quiet = 0 } else quiet += count
                    if (endpoint && voiced > 4800 && quiet > 16000) break
                }
                if (endpoint && voiced <= 4800) shortArrayOf() else output.copyOf(size)
            } finally { runCatching { recorder.stop() }; recorder.release() }
        }
    }
    fun wav(pcm: ShortArray): ByteArray = ByteBuffer.allocate(44 + pcm.size * 2).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("RIFF".toByteArray()); putInt(36 + pcm.size * 2); put("WAVEfmt ".toByteArray()); putInt(16)
        putShort(1); putShort(1); putInt(16000); putInt(32000); putShort(2); putShort(16)
        put("data".toByteArray()); putInt(pcm.size * 2); pcm.forEach { putShort(it) }
    }.array()
}

internal object WakeTemplates {
    private fun preferences(context: Context) = context.getSharedPreferences("tiller-wake", Context.MODE_PRIVATE)
    fun load(context: Context): List<List<FloatArray>> = runCatching {
        val raw = preferences(context).getString("templates", null) ?: return emptyList()
        require(raw.length <= 200000)
        val all = JSONArray(raw); require(all.length() == 3)
        List(3) { i ->
            val frames = all.getJSONArray(i); require(frames.length() in 19..200)
            List(frames.length()) { j ->
                val values = frames.getJSONArray(j); require(values.length() == 12)
                FloatArray(12) { k -> values.getDouble(k).toFloat().also { require(it.isFinite()) } }
            }
        }
    }.getOrDefault(emptyList())
    fun save(context: Context, templates: List<List<FloatArray>>) {
        require(templates.size == 3 && templates.all { it.isNotEmpty() })
        val all = JSONArray()
        templates.forEach { frames ->
            val array = JSONArray(); frames.forEach { frame -> array.put(JSONArray(frame.toList())) }; all.put(array)
        }
        check(preferences(context).edit().putString("templates", all.toString()).commit())
    }
    fun clear(context: Context) { preferences(context).edit().clear().apply() }
}
