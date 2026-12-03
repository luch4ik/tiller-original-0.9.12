package online.luchik.helm.voice

/**
 * PCM conversion shared by every platform that has to touch the microphone
 * itself. iOS captures in the hardware format — float, at 44.1 or 48 kHz — while
 * a lane declares its own rate (16 kHz in on every bridge lane, 24 kHz out on
 * Gemini and Qwen), and 44.1 kHz divides into neither. So this interpolates
 * rather than dropping samples, which would alias speech into a buzz.
 *
 * It lives here rather than in iosMain because that is the whole point: this is
 * arithmetic, and arithmetic should be tested on the host rather than discovered
 * on a macOS runner.
 */
fun resampleToPcm16(samples: FloatArray, ratio: Double): ShortArray {
    if (samples.size < 2 || ratio <= 0.0) return ShortArray(0)
    val capacity = (((samples.size - 1) / ratio) + 1).toInt().coerceAtLeast(0)
    val out = ShortArray(capacity)
    var produced = 0
    var position = 0.0
    while (position < samples.size - 1 && produced < out.size) {
        val index = position.toInt()
        val fraction = (position - index).toFloat()
        val value = samples[index] * (1f - fraction) + samples[index + 1] * fraction
        out[produced] = (value.coerceIn(-1f, 1f) * 32767f).toInt().toShort()
        produced++
        position += ratio
    }
    return if (produced == out.size) out else out.copyOf(produced)
}

/** Little-endian, the order every realtime lane's `input_audio_buffer.append` expects. */
fun ShortArray.toPcmBytes(): ByteArray {
    val out = ByteArray(size * 2)
    for (i in indices) {
        val value = this[i].toInt()
        out[i * 2] = (value and 0xFF).toByte()
        out[i * 2 + 1] = ((value shr 8) and 0xFF).toByte()
    }
    return out
}

fun ByteArray.toPcmShorts(): ShortArray {
    val out = ShortArray(size / 2)
    for (i in out.indices) {
        out[i] = ((this[i * 2].toInt() and 0xFF) or (this[i * 2 + 1].toInt() shl 8)).toShort()
    }
    return out
}
