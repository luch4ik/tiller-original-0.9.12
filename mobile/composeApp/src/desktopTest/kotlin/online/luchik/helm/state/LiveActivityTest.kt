package online.luchik.helm.state

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A read-only `claude-*` thread is fed by the helm's transcript watch (`item/started|completed` pushes). Each
 * push stamps `liveActivityAt` ("the transcript is updating"); 60 s of silence earns exactly
 * one `thread/status` liveness check — an event-driven timer, never a poll loop.
 */
class LiveActivityTest {
    private fun agentRow(threadId: String, id: String) = HelmEvent(
        seq = 1,
        method = "item/completed",
        params = buildJsonObject {
            put("threadId", threadId)
            put("item", buildJsonObject { put("id", id); put("type", "agentMessage"); put("text", "working…") })
        },
    )

    @Test fun pushedRowsStampActivityAndSilenceEarnsOneStatusCheck() = runBlocking<Unit> {
        LoopbackHelm { _, method, _ ->
            if (method == "thread/status") 200 to """{"result":{"readOnly":true,"terminal":{"available":true,"kind":"tmux","label":"pane 1"},"queued":[]}}"""
            else 200 to """{"result":{}}"""
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val session = HelmSession(helm.client, scope)
                val chat = session.chat
                chat.resetTo("claude-a", "/tmp")
                chat.readOnly = true
                session.livenessQuietMs = 80
                assertNull(chat.liveActivityAt)

                session.apply(agentRow("claude-b", "foreign"))
                assertNull(chat.liveActivityAt, "another thread's rows are not this thread's activity")
                assertTrue(chat.items.isEmpty())

                session.apply(agentRow("claude-a", "a1"))
                val first = assertNotNull(chat.liveActivityAt)
                assertEquals(1, chat.items.size)
                delay(30)
                session.apply(agentRow("claude-a", "a2"))
                assertTrue(assertNotNull(chat.liveActivityAt) >= first)
                assertTrue(helm.calls("thread/status").isEmpty(), "no check while rows keep coming")

                withTimeout(5_000) { while (helm.calls("thread/status").isEmpty()) delay(10) }
                delay(300)
                assertEquals(1, helm.calls("thread/status").size, "one check after the quiet period, then silence — no polling")
                assertEquals("pane 1", chat.terminal?.label, "the status answer heals terminal/readOnly state")
                assertTrue(chat.readOnly)

                // A new row re-arms the timer for one more check.
                session.apply(agentRow("claude-a", "a3"))
                withTimeout(5_000) { while (helm.calls("thread/status").size < 2) delay(10) }
                delay(300)
                assertEquals(2, helm.calls("thread/status").size)
            } finally {
                scope.cancel()
            }
        }
    }

    @Test fun aWritableThreadNeverStampsOrChecks() = runBlocking<Unit> {
        LoopbackHelm { _, _, _ -> 200 to """{"result":{}}""" }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val session = HelmSession(helm.client, scope)
                session.chat.resetTo("claude-a", "/tmp")
                session.livenessQuietMs = 40
                session.apply(agentRow("claude-a", "a1"))
                assertNull(session.chat.liveActivityAt)
                delay(250)
                assertTrue(helm.calls("thread/status").isEmpty())
                // Leaving the thread drops the stamp with the rest of the conversation state.
                session.chat.readOnly = true
                session.apply(agentRow("claude-a", "a2"))
                assertNotNull(session.chat.liveActivityAt)
                session.newThread()
                assertNull(session.chat.liveActivityAt)
                delay(150)
                assertTrue(helm.calls("thread/status").isEmpty(), "a cancelled timer never fires for the old thread")
            } finally {
                scope.cancel()
            }
        }
    }
}
