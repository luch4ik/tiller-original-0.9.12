package online.luchik.helm.voice

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class StreamingPcmTest {
    @Test fun packetBoundariesIncludingOddByteSplitsDoNotChangeSpeech() {
        val input = ShortArray(16_000) { (sin(it * 2 * PI * 440 / 16_000) * 24_000).toInt().toShort() }.toPcmBytes()
        for (rate in listOf(16_000, 24_000, 48_000)) {
            val expected = StreamingPcmResampler(16_000, rate).convert(input)
            val converter = StreamingPcmResampler(16_000, rate)
            val parts = input.asList().chunked(317).map { converter.convert(it.toByteArray()) }
            assertContentEquals(expected, parts.fold(ByteArray(0)) { all, part -> all + part })
            assertTrue(abs(expected.size / 2 - rate) <= 3)
            assertTrue(expected.toPcmShorts().max() > 23_000)
        }
    }

    @Test fun equalRateIsLosslessIncludingExtremes() {
        val bytes = shortArrayOf(Short.MIN_VALUE, -1, 0, 1, Short.MAX_VALUE).toPcmBytes()
        assertContentEquals(bytes, StreamingPcmResampler(16_000, 16_000).convert(bytes))
    }

    @Test fun overflowKeepsRecentWholeSamplesAndUnderflowPadsSilence() {
        val queue = PcmFrameBuffer(8)
        queue.offer(shortArrayOf(1, 2, 3).toPcmBytes())
        queue.offer(shortArrayOf(4, 5, 6).toPcmBytes())
        assertContentEquals(shortArrayOf(3, 4, 5, 6, 0), queue.read(10).toPcmShorts())
        assertEquals(0, queue.size)
        queue.offer(shortArrayOf(1, 2, 3, 4, 5, 6).toPcmBytes())
        assertContentEquals(shortArrayOf(3, 4, 5, 6), queue.read(8).toPcmShorts())
    }

    @Test fun mutedFramesAreConsumedAndCannotBeReplayedOnUnmute() {
        val queue = PcmFrameBuffer(8)
        queue.offer(shortArrayOf(2000, -2000).toPcmBytes())
        assertContentEquals(ByteArray(4), queue.read(4, muted = true))
        queue.offer(shortArrayOf(17).toPcmBytes())
        assertContentEquals(shortArrayOf(17, 0), queue.read(4).toPcmShorts())
        queue.offer(shortArrayOf(42).toPcmBytes()); queue.clear()
        assertContentEquals(ByteArray(2), queue.read(2))
    }
}
