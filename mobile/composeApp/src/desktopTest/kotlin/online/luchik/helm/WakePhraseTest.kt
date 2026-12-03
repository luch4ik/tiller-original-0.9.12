package online.luchik.helm

import kotlin.test.*
import kotlin.math.*

class WakePhraseTest {
    private fun tone(hz: Double, gain: Double = 1.0) = ShortArray(16000) {
        (9000 * gain * sin(2 * PI * hz * it / 16000)).toInt().toShort()
    }
    @Test fun rejectsSilenceAndUnboundedInput() {
        assertTrue(WakePhrase.features(ShortArray(16000)).isEmpty())
        assertTrue(WakePhrase.features(ShortArray(64001)).isEmpty())
        assertFalse(WakePhrase.matches(emptyList(), List(3) { emptyList() }))
    }
    @Test fun acousticMatchAndGainInvariance() {
        val reference = WakePhrase.features(tone(440.0))
        assertTrue(reference.isNotEmpty())
        assertTrue(WakePhrase.matches(WakePhrase.features(tone(440.0, .5)), List(3) { reference }))
        assertFalse(WakePhrase.matches(WakePhrase.features(tone(2700.0)), List(3) { reference }))
        assertFalse(WakePhrase.matches(reference, listOf(reference)))
    }
    @Test fun malformedFeaturesNeverMatch() {
        assertEquals(Float.POSITIVE_INFINITY, WakePhrase.distance(List(20) { floatArrayOf(Float.NaN) }, List(20) { FloatArray(12) }))
    }
}
