package online.luchik.helm.net

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The away listener keeps its replay cursor across process deaths. */
class StreamCursorPersistenceTest {
    @Test fun aCursorSurvivesAnEncodeDecodeRoundTrip() {
        val cursor = StreamCursor()
        cursor.ready(StreamReady(seq = 120, bootId = "boot-a", resync = false))
        cursor.seen(150)
        val restored = decodeStreamCursor(cursor.encode())
        assertEquals(150, restored.lastSeq)
        assertEquals("boot-a", restored.bootId)
    }

    @Test fun aRestoredCursorStillRecognisesAHelmRestart() {
        val restored = decodeStreamCursor("150:boot-a")
        assertTrue(restored.ready(StreamReady(seq = 12, bootId = "boot-b", resync = false)), "another boot is stale")
        assertEquals(12, restored.lastSeq)
        assertEquals("boot-b", restored.bootId)
        val same = decodeStreamCursor("150:boot-a")
        assertFalse(same.ready(StreamReady(seq = 190, bootId = "boot-a", resync = false)))
        assertEquals(150, same.lastSeq, "a complete replay keeps the cursor where the replayed frames move it")
    }

    @Test fun unreadableStateIsAFreshCursor() {
        for (raw in listOf(null, "", "garbage", "-4:boot", ":boot")) {
            val cursor = decodeStreamCursor(raw)
            assertEquals(0, cursor.lastSeq, "for $raw")
            assertNull(cursor.bootId, "for $raw")
        }
        assertNull(decodeStreamCursor("7:").bootId)
        assertEquals("b:c", decodeStreamCursor("7:b:c").bootId)
    }
}
