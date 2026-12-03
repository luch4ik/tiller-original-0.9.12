package online.luchik.helm.voice

/** A standard mono PCM16 WAV, accepted by the existing transcription endpoint. */
internal fun pcmWave(pcm: ByteArray, rate: Int): ByteArray {
    require(rate in 8_000..96_000 && pcm.size % 2 == 0)
    val wav = ByteArray(44 + pcm.size)
    fun ascii(at: Int, value: String) { value.forEachIndexed { i, ch -> wav[at + i] = ch.code.toByte() } }
    fun number(at: Int, value: Int, size: Int) { repeat(size) { wav[at + it] = (value ushr (it * 8)).toByte() } }
    ascii(0, "RIFF"); number(4, wav.size - 8, 4); ascii(8, "WAVE")
    ascii(12, "fmt "); number(16, 16, 4); number(20, 1, 2); number(22, 1, 2)
    number(24, rate, 4); number(28, rate * 2, 4); number(32, 2, 2); number(34, 16, 2)
    ascii(36, "data"); number(40, pcm.size, 4); pcm.copyInto(wav, 44)
    return wav
}

/** Keep the upload's extension consistent with the platform recorder's bytes. */
fun recordingFilename(bytes: ByteArray, stem: String): String =
    if (bytes.size >= 12 && bytes.copyOfRange(0, 4).decodeToString() == "RIFF" &&
        bytes.copyOfRange(8, 12).decodeToString() == "WAVE") "$stem.wav" else "$stem.m4a"
