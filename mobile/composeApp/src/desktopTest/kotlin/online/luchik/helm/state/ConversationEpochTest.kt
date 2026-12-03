package online.luchik.helm.state

import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import online.luchik.helm.FilePickResult
import online.luchik.helm.PickedFile
import online.luchik.helm.net.HelmClient
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** New-chat state leaks: what the operator saw on the phone on 2026-09-16. */
class ConversationEpochTest {
    private fun session(scope: CoroutineScope) =
        // Port 9 is discard: every upload attempt fails fast, which is all these tests need.
        HelmSession(HelmClient(HttpClient(OkHttp), "http://127.0.0.1:9", "test-token"), scope)

    @Test fun newThreadBumpsTheEpochAndDropsPendingAttachments() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val session = session(scope)
            assertEquals(0, session.conversation)
            session.attachFiles(FilePickResult(listOf(PickedFile("photo.png", ByteArray(16)))))
            delay(300)
            assertEquals(1, session.pendingAttachments.size, "attachment is pending before the new thread")
            session.newThread()
            assertEquals(1, session.conversation)
            assertTrue(session.pendingAttachments.isEmpty(), "a fresh thread starts with an empty composer strip")
            session.newThread()
            assertEquals(2, session.conversation)
        } finally {
            scope.cancel()
        }
    }

    @Test fun pickingTheSameModelDoesNotResetTheThread() {
        // Both clients used to call newThread() before pickModel() for every non-hermes row.
        val open = "codex-thread-1"
        val native = ModelChoice("gpt-5.5", "gpt-5.5", null)
        assertEquals(false, routeNeedsFreshThread(open, native, native))
        assertEquals(false, routeNeedsFreshThread(open, native, ModelChoice("gpt-5.6", "gpt-5.6", null)))
        assertEquals(true, routeNeedsFreshThread(open, native, ModelChoice("hermes-agent", "Hermes", "hermes")))
    }
}
