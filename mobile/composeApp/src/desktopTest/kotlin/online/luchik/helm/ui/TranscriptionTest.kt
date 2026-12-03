package online.luchik.helm.ui

import kotlinx.coroutines.*
import kotlin.test.*

class TranscriptionTest {
    @Test fun successAndFailureOnlyReachTheOriginalConversation() = runBlocking {
        for (fail in listOf(false, true)) {
            for (switch in listOf(false, true)) {
                var conversation = 4
                var delivered: Result<String>? = null
                transcribeForConversation(4, { conversation }, {
                    if (switch) conversation++
                    if (fail) error("Synthetic failure")
                    "Synthetic speech"
                }) { delivered = it }
                if (switch) assertNull(delivered)
                else if (fail) assertTrue(delivered!!.isFailure)
                else assertEquals("Synthetic speech", delivered!!.getOrThrow())
            }
        }
    }
    @Test fun cancellationIsNotPresentedAsARecordingError() = runBlocking {
        var delivered = false
        assertFailsWith<CancellationException> {
            transcribeForConversation(1, { 1 }, { throw CancellationException("switched thread") }) { delivered = true }
        }
        assertFalse(delivered)
    }

    @Test fun aRecordingMidRunSteersItUnlessFilesOrATerminalNeedReview() {
        assertTrue(recordingSteers(running = true, readOnly = false, hasAttachments = false))
        assertFalse(recordingSteers(running = false, readOnly = false, hasAttachments = false), "idle: the draft, for review")
        assertFalse(recordingSteers(running = true, readOnly = false, hasAttachments = true), "files cannot ride a steer")
        assertFalse(recordingSteers(running = true, readOnly = true, hasAttachments = false), "a watched terminal queues instead")
    }

    @Test fun speechJoinsTheTypedDraftAsItsOwnParagraph() {
        assertEquals("go left\nand then stop", draftWithSpeech(" go left ", "and then stop "))
        assertEquals("and then stop", draftWithSpeech("  ", "and then stop"))
        assertEquals("typed", draftWithSpeech("typed", " "))
    }
}
