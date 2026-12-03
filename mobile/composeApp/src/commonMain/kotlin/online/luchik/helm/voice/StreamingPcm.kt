package online.luchik.helm.voice

/** Stateful mono PCM16 conversion: packet boundaries never drop samples or reset phase. */
internal class StreamingPcmResampler(private val inputRate: Int, private val outputRate: Int) {
    init { require(inputRate in 8_000..96_000 && outputRate in 8_000..96_000) }
    private var lowByte = -1
    private var previous = 0
    private var index = 0L
    private var next = 0L

    fun convert(bytes: ByteArray): ByteArray {
        val output = ByteArray(((bytes.size / 2 + 2).toLong() * outputRate / inputRate + 2).toInt() * 2)
        var written = 0
        for (byte in bytes) {
            if (lowByte < 0) { lowByte = byte.toInt() and 255; continue }
            val sample = (lowByte or (byte.toInt() shl 8)).toShort().toInt()
            lowByte = -1
            val position = index * outputRate
            while (next <= position) {
                val value = if (index == 0L) sample else {
                    val fraction = next - (index - 1) * outputRate
                    (previous + (sample - previous).toLong() * fraction / outputRate).toInt()
                }
                output[written++] = value.toByte()
                output[written++] = (value shr 8).toByte()
                next += inputRate
            }
            previous = sample
            index++
        }
        return output.copyOf(written)
    }
}

/** Bounded, sample-aligned PCM storage. Callers synchronize across audio threads. */
internal class PcmFrameBuffer(capacityBytes: Int) {
    private val bytes = ByteArray(capacityBytes.also { require(it > 0 && it % 2 == 0) })
    private var start = 0
    var size = 0; private set

    fun offer(pcm: ByteArray) {
        require(pcm.size % 2 == 0)
        val offset = (pcm.size - bytes.size).coerceAtLeast(0)
        val count = pcm.size - offset
        val overflow = (size + count - bytes.size).coerceAtLeast(0)
        start = (start + overflow) % bytes.size
        size -= overflow
        for (i in offset until pcm.size) {
            bytes[(start + size) % bytes.size] = pcm[i]
            size++
        }
    }

    /** Missing samples are silence. Muting consumes queued samples so they cannot leak later. */
    fun read(count: Int, muted: Boolean = false): ByteArray {
        require(count >= 0 && count % 2 == 0)
        val output = ByteArray(count)
        val used = minOf(count, size)
        if (!muted) for (i in 0 until used) output[i] = bytes[(start + i) % bytes.size]
        start = (start + used) % bytes.size
        size -= used
        return output
    }

    fun clear() { start = 0; size = 0 }
}
