package online.luchik.helm.voice

import kotlin.math.sin
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The iOS capture path cannot be run on this host, so the arithmetic it depends
 * on is tested here instead: a lane declares 16 or 24 kHz while the microphone
 * gives 44.1 or 48 kHz, and getting this wrong is silently bad audio rather than
 * a crash.
 */
class PcmTest {
    @Test
    fun `48k to 16k keeps a third of the samples and the wave's shape`() {
        val tone = FloatArray(4800) { sin(2.0 * Math.PI * 440.0 * it / 48000.0).toFloat() }
        val out = resampleToPcm16(tone, 3.0)
        assertEquals(1600, out.size, "48 kHz → 16 kHz is exactly a third")
        // A 440 Hz tone must still be a 440 Hz tone, not a buzz: sample the
        // result back and check it crosses zero at the same rate as the source.
        val crossings = out.toList().zipWithNext().count { (a, b) -> (a >= 0) != (b >= 0) }
        val expected = 2 * 440 * 1600 / 16000
        assertTrue(abs(crossings - expected) <= 2, "expected ~$expected crossings, got $crossings")
    }

    @Test
    fun `a rate that does not divide evenly still produces the right length`() {
        // 44.1 kHz is the awkward one: it divides into neither 16 nor 24 kHz.
        val source = FloatArray(4410) { 0.5f }
        assertEquals(1600, resampleToPcm16(source, 44100.0 / 16000.0).size)
        assertEquals(2400, resampleToPcm16(source, 44100.0 / 24000.0).size)
    }

    @Test
    fun `loud input saturates instead of wrapping around`() {
        // Clipping past ±1 without a clamp turns the loudest speech into a click.
        val out = resampleToPcm16(FloatArray(64) { 4f }, 1.0)
        assertTrue(out.all { it.toInt() == 32767 }, "over-range samples must clamp to full scale")
        val quiet = resampleToPcm16(FloatArray(64) { -4f }, 1.0)
        assertTrue(quiet.all { it.toInt() == -32767 })
    }

    @Test
    fun `bytes round trip through the wire format`() {
        val samples = shortArrayOf(0, 1, -1, 32767, -32768, 1234)
        val bytes = samples.toPcmBytes()
        assertEquals(samples.size * 2, bytes.size)
        // Little-endian, as every lane's input_audio_buffer.append expects:
        // sample 1 lands as 0x01 0x00 and 1234 (0x04D2) as 0xD2 0x04.
        assertEquals(0x01.toByte(), bytes[2])
        assertEquals(0x00.toByte(), bytes[3])
        assertEquals(0xD2.toByte(), bytes[10])
        assertEquals(0x04.toByte(), bytes[11])
        assertTrue(samples.contentEquals(bytes.toPcmShorts()))
    }

    @Test
    fun `degenerate input is empty rather than a crash`() {
        assertEquals(0, resampleToPcm16(FloatArray(0), 3.0).size)
        assertEquals(0, resampleToPcm16(FloatArray(1), 3.0).size, "one sample has nothing to interpolate between")
        assertEquals(0, resampleToPcm16(FloatArray(10) { 1f }, 0.0).size)
        assertEquals(0, ByteArray(1).toPcmShorts().size, "a half sample is not a sample")
    }
}
