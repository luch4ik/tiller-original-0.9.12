package online.luchik.helm.voice

import java.io.ByteArrayInputStream
import javax.sound.sampled.AudioSystem
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals

class PcmWaveTest {
    @Test fun platformDecoderReadsCarDictationAndItsUploadName() {
        val pcm = shortArrayOf(Short.MIN_VALUE, 0, 42, Short.MAX_VALUE).toPcmBytes()
        val wav = pcmWave(pcm, 16_000)
        AudioSystem.getAudioInputStream(ByteArrayInputStream(wav)).use { stream ->
            assertEquals(16_000f, stream.format.sampleRate)
            assertEquals(1, stream.format.channels)
            assertEquals(16, stream.format.sampleSizeInBits)
            assertContentEquals(pcm, stream.readBytes())
        }
        assertEquals("mic.wav", recordingFilename(wav, "mic"))
        assertEquals("voice.m4a", recordingFilename(byteArrayOf(1, 2, 3), "voice"))
    }
}
