package online.luchik.helm.state

import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.HelmEvent
import kotlin.test.Test
import kotlin.test.assertEquals

/** After a helm restart a held approval card could answer a different prompt under the same id. */
class PromptReplaceTest {
    @Test fun aPromptAnnouncedAgainUnderAHeldIdShowsTheHelmsVersion() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            // Port 9 is discard: nothing here talks to a helm.
            val session = HelmSession(HelmClient(HttpClient(OkHttp), "http://127.0.0.1:9", "test-token"), scope)
            fun approval(seq: Long, command: String) = HelmEvent(seq = seq, method = "tiller/approvalRequested", params = buildJsonObject {
                put("id", 7_000_001L); put("threadId", "hermes-a"); put("method", "hermes/approval")
                put("params", buildJsonObject { put("threadId", "hermes-a"); put("command", command) })
            })
            session.apply(approval(1, "ls"))
            val nonce = session.approvalNonce
            session.apply(approval(2, "ls"))
            assertEquals(nonce, session.approvalNonce, "a replay of the same prompt changes nothing")
            session.apply(approval(3, "rm -rf build"))
            assertEquals(1, session.approvals.size)
            assertEquals("rm -rf build", session.approvals.single().params.str("command"))
            assertEquals(nonce + 1, session.approvalNonce, "the dock hears about the new prompt")

            fun question(seq: Long, text: String, vararg choices: String) = HelmEvent(seq = seq, method = "tiller/clarifyRequested", params = buildJsonObject {
                put("id", 8_000_001L); put("threadId", "hermes-a"); put("question", text)
                put("choices", buildJsonArray { choices.forEach { add(it) } })
            })
            session.apply(question(4, "Which file?", "a.txt", "b.txt"))
            session.apply(question(5, "Delete the backups?", "Yes", "No"))
            assertEquals(1, session.clarifies.size)
            assertEquals("Delete the backups?", session.clarifies.single().question)
            assertEquals(listOf("Yes", "No"), session.clarifies.single().choices)
        } finally {
            scope.cancel()
        }
    }
}
