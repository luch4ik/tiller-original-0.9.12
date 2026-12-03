package online.luchik.helm

import kotlin.math.*

/** Experimental speaker-dependent acoustic templates, not speech recognition or authentication.
 * No words, language model, network, or retained raw audio. 16kHz mono PCM only. */
object WakePhrase {
    const val SAMPLE_RATE = 16000
    private const val FRAME = 320
    private const val BANDS = 20
    private val coefficients = DoubleArray(BANDS) { i ->
        val mel = 2595 * log10(1 + 7000.0 / 700) * (i + 1) / (BANDS + 1)
        2 * cos(2 * PI * (700 * (10.0.pow(mel / 2595) - 1)) / SAMPLE_RATE)
    }
    fun features(pcm: ShortArray): List<FloatArray> {
        if (pcm.size !in 6400..64000) return emptyList()
        val frames = pcm.size / FRAME
        val rms = DoubleArray(frames) { f ->
            sqrt((0 until FRAME).sumOf { pcm[f * FRAME + it].toDouble().pow(2) } / FRAME) / 32768
        }
        val peak = rms.maxOrNull() ?: return emptyList()
        if (peak < .012) return emptyList()
        val gate = max(.006, peak * .12)
        val first = rms.indexOfFirst { it >= gate }
        val last = rms.indexOfLast { it >= gate }
        if (last - first < 18) return emptyList()
        return (first..last).map { f ->
            val energies = DoubleArray(BANDS) { b ->
                var previous = 0.0; var before = 0.0
                for (i in 0 until FRAME) {
                    val at = f * FRAME + i
                    val sample = (pcm[at].toDouble() - .97 * (if (at > 0) pcm[at - 1].toDouble() else 0.0)) / 32768
                    val current = sample * (.5 - .5 * cos(2 * PI * i / (FRAME - 1))) + coefficients[b] * previous - before
                    before = previous; previous = current
                }
                ln(max(1e-9, previous * previous + before * before - coefficients[b] * previous * before))
            }
            val cepstra = DoubleArray(12) { c -> (0 until BANDS).sumOf { b -> energies[b] * cos(PI * (c + 1) * (b + .5) / BANDS) } }
            val norm = sqrt(cepstra.sumOf { it * it }).coerceAtLeast(1e-9)
            FloatArray(12) { (cepstra[it] / norm).toFloat() }
        }
    }
    fun distance(a: List<FloatArray>, b: List<FloatArray>): Float {
        if (a.size !in 19..200 || b.size !in 19..200 || a.any { it.size != 12 || it.any { v -> !v.isFinite() } } || b.any { it.size != 12 || it.any { v -> !v.isFinite() } }) return Float.POSITIVE_INFINITY
        if (a.size.toFloat() / b.size !in .65f..1.55f) return Float.POSITIVE_INFINITY
        var previous = FloatArray(b.size + 1) { Float.POSITIVE_INFINITY }; previous[0] = 0f
        for (i in a.indices) {
            val current = FloatArray(b.size + 1) { Float.POSITIVE_INFINITY }
            for (j in b.indices) {
                if (abs(i.toFloat() / a.size - j.toFloat() / b.size) > .25f) continue
                var dot = 0f
                for (k in 0 until 12) dot += a[i][k] * b[j][k]
                current[j + 1] = (1f - dot.coerceIn(-1f, 1f)) + min(previous[j], min(previous[j + 1], current[j]))
            }
            previous = current
        }
        return previous.last() / max(a.size, b.size)
    }
    fun matches(candidate: List<FloatArray>, templates: List<List<FloatArray>>): Boolean {
        if (templates.size != 3) return false
        val distances = templates.map { distance(candidate, it) }.sorted()
        // Intentionally conservative. Must be calibrated with real-room negative examples.
        return distances[1] < .16f && distances[2] < .24f
    }
}
