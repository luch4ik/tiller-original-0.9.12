package online.luchik.helm.state

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TurnTimingTest {
    @Test fun formatsWholeSecondsAndMinutes() {
        for ((ms, label) in listOf(0L to "0 s", 8999L to "8 s", 59_999L to "59 s", 60_000L to "1 min", 72_000L to "1 min 12 s", 180_000L to "3 min", 3_600_000L to "60 min")) {
            assertEquals(label, formatWorkedTime(ms))
        }
    }

    @Test fun prefersServerTimingIncludingZero() {
        assertEquals(8000L, turnElapsedMs(8000, 1000, 73_000))
        assertEquals(0L, turnElapsedMs(0, 1000, 73_000))
        assertEquals(8000L, turnElapsedMs(8000, null, 73_000))
    }

    @Test fun fallsBackToLocalStartAndClampsClockSkew() {
        assertEquals(72_000L, turnElapsedMs(null, 1000, 73_000))
        assertEquals(72_000L, turnElapsedMs(-1, 1000, 73_000))
        assertEquals(0L, turnElapsedMs(null, 80_000, 73_000))
        assertNull(turnElapsedMs(null, null, 73_000))
    }

    private fun completed(elapsedMs: Long? = null, threadId: String = "t") = HelmEvent(
        seq = 1,
        method = "turn/completed",
        params = buildJsonObject {
            put("threadId", threadId)
            put("turn", buildJsonObject {
                put("id", "one")
                put("status", "completed")
                elapsedMs?.let { put("elapsedMs", it) }
            })
        },
    )

    private fun store() = ChatStore().apply {
        threadId = "t"
        upsert(buildJsonObject { put("id", "commentary"); put("type", "agentMessage") }, "one")
        upsert(buildJsonObject { put("id", "final"); put("type", "agentMessage") }, "one")
        activeTurnId = "one"
        running = true
        turnStartedAt = 1
    }

    @Test fun completionAttachesServerTimingOnlyToFinalReplyWithoutModel() {
        for (elapsed in listOf(0L, 8000L)) {
            val chat = store()
            chat.apply(completed(elapsed))
            assertNull(chat.items.first().elapsedMs)
            assertEquals(elapsed, chat.items.last().elapsedMs)
            assertNull(chat.turnStartedAt)
            chat.apply(completed())
            assertEquals(elapsed, chat.items.last().elapsedMs, "replay keeps timing")
        }
    }

    @Test fun completionCapturesFallbackBeforeClearingStart() {
        val chat = store()
        val before = nowMs()
        chat.turnStartedAt = before - 72_000
        chat.apply(completed())
        assertTrue(chat.items.last().elapsedMs!! in 72_000..(nowMs() - before + 72_000))
        assertNull(chat.turnStartedAt)
    }

    @Test fun foreignCompletionCannotAttachTiming() {
        val chat = store()
        chat.apply(completed(8000, "other"))
        assertNull(chat.items.last().elapsedMs)
        assertEquals(1L, chat.turnStartedAt)
    }

    @Test fun liveTimingSurvivesHydratedItemMerge() {
        val chat = store()
        chat.apply(completed(8000))
        val hydrated = ItemState("final", "agentMessage", null)
        hydrated.mergeLive(chat.items.last())
        assertEquals(8000L, hydrated.elapsedMs)
    }
}
