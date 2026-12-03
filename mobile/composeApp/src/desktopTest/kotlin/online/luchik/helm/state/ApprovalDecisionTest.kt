package online.luchik.helm.state

import java.util.Collections
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import online.luchik.helm.net.HelmError
import online.luchik.helm.net.HelmEvent
import kotlin.test.*

/**
 * A decision that does not reach the helm must not take the card down: the run is still blocked
 * on it (2026-10-24 audit — the card used to vanish at the tap and return only on a reconnect).
 */
class ApprovalDecisionTest {
    private fun requested(id: Long) = HelmEvent(1, "tiller/approvalRequested", buildJsonObject {
        put("id", id)
        put("method", "item/commandExecution/requestApproval")
        put("params", buildJsonObject { put("threadId", "hermes-fixture"); put("command", "ls") })
    })

    @Test fun aFailedDecisionKeepsTheCardSaysWhyAndRetries() = runBlocking {
        val answer = AtomicReference(409 to """{"error":"approval → 502"}""")
        val posts = Collections.synchronizedList(mutableListOf<String>())
        LoopbackHelm { path, _, _ ->
            if (path.startsWith("/api/approvals/")) { posts += path; answer.get() } else 200 to "{}"
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val session = HelmSession(helm.client, scope)
            try {
                session.apply(requested(7))
                val card = session.approvals.single()
                session.decide(card, Verdict.Once)
                assertEquals(Verdict.Once, session.decidingApprovals[7L], "sending")
                assertEquals(listOf(7L), session.approvals.map { it.id }, "the card stays while the decision is on the wire")
                session.decide(card, Verdict.Deny) // one tap, one POST
                withTimeout(5_000) { while (session.approvalErrors[7L] == null) delay(10) }
                assertEquals(listOf(7L), session.approvals.map { it.id }, "the run is still blocked: the card stays")
                assertTrue(session.approvalErrors[7L]!!.contains("approval → 502"))
                assertTrue(session.decidingApprovals.isEmpty())
                assertEquals(1, posts.size)

                answer.set(200 to """{"ok":true}""")
                session.decide(card, Verdict.Once)
                withTimeout(5_000) { while (session.approvals.isNotEmpty()) delay(10) }
                assertNull(session.approvalErrors[7L])
                assertEquals(2, posts.size)
            } finally { session.close(); scope.cancel() }
        }
    }

    @Test fun aPromptTheHelmNoLongerHoldsLeavesTheDock() = runBlocking {
        LoopbackHelm { path, _, _ ->
            if (path.startsWith("/api/approvals/")) 409 to """{"error":"No pending claude approval 1000001"}""" else 200 to "{}"
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val session = HelmSession(helm.client, scope)
            try {
                session.apply(requested(1_000_001))
                session.decide(session.approvals.single(), Verdict.Deny)
                withTimeout(5_000) { while (session.approvals.isNotEmpty()) delay(10) }
                assertTrue(session.approvalErrors.isEmpty())
            } finally { session.close(); scope.cancel() }
        }
    }

    @Test fun aResolvedEventClearsAStaleFailure() = runBlocking {
        LoopbackHelm { path, _, _ ->
            if (path.startsWith("/api/approvals/")) 503 to """{"error":"Laptop is offline."}""" else 200 to "{}"
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val session = HelmSession(helm.client, scope)
            try {
                session.apply(requested(9))
                session.decide(session.approvals.single(), Verdict.Once)
                withTimeout(5_000) { while (session.approvalErrors[9L] == null) delay(10) }
                assertEquals(1, session.approvals.size)
                // Decided from another device meanwhile.
                session.apply(HelmEvent(2, "tiller/approvalResolved", buildJsonObject { put("id", 9); put("decision", "accept") }))
                assertTrue(session.approvals.isEmpty())
                assertTrue(session.approvalErrors.isEmpty())
            } finally { session.close(); scope.cancel() }
        }
    }

    @Test fun goneDecisionsAreRecognisedTransportFailuresAreNot() {
        assertTrue(isGoneDecision(HelmError("That approval is gone.")))
        assertTrue(isGoneDecision(HelmError("No pending approval 5")))
        assertTrue(isGoneDecision(HelmError("Claude is no longer running; that approval has expired.")))
        assertTrue(isGoneDecision(HelmError("POST /api/approvals/5 → 404")))
        assertFalse(isGoneDecision(HelmError("approval → 502")))
        assertFalse(isGoneDecision(HelmError("Laptop is offline.")))
        assertFalse(isGoneDecision(java.io.IOException("connection reset")))
    }
}
