package online.luchik.helm.state

import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import online.luchik.helm.net.HelmEvent
import kotlin.test.*

class ClientRecoveryTest {
    @Test fun laptopUnauthorizedDoesNotDiscardAValidSession() = runBlocking {
        for (auth in listOf(200, 401, 503)) {
            var checks = 0
            LoopbackHelm { path, _, _ -> when (path) {
                "/api/session" -> { checks++; auth to """{"authenticated":true}""" }
                else -> 401 to """{"error":"Laptop bridge rejected"}"""
            } }.use { helm ->
                val scope = CoroutineScope(coroutineContext + SupervisorJob())
                val session = HelmSession(helm.client, scope)
                try {
                    runCatching { helm.client.listClaudeSessions() }
                    withTimeout(5_000) { while (checks == 0) delay(10) }
                    delay(100)
                    assertEquals(auth == 401, session.conn == ConnState.AuthRequired)
                    assertEquals(1, checks, "confirmation never recursively checks itself")
                } finally { session.close(); scope.cancel() }
            }
        }
    }

    @Test fun earlySteerWaitsForTurnAndOnlyAcknowledgesAcceptance() = runBlocking {
        LoopbackHelm { _, _, _ -> 200 to """{"result":{}}""" }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val session = HelmSession(helm.client, scope)
            try {
                session.chat.threadId = "hermes-fixture"
                session.chat.running = true
                var accepted = false
                session.steer("Please keep it brief", onAccepted = { accepted = true })
                delay(100)
                assertFalse(accepted)
                assertTrue(helm.calls("turn/steer").isEmpty())
                session.apply(HelmEvent(1, "turn/started", buildJsonObject {
                    put("threadId", "hermes-fixture"); put("turn", buildJsonObject { put("id", "turn-fixture") })
                }))
                withTimeout(5_000) { while (!accepted) delay(10) }
                assertEquals(1, helm.calls("turn/steer").size)
                assertEquals("accepted", session.chat.items.single().steerDelivery)
            } finally { session.close(); scope.cancel() }
        }
    }

    @Test fun unknownTurnKeepsTheDraftAndReportsWhy() = runBlocking {
        LoopbackHelm { _, _, _ -> 200 to """{"result":{}}""" }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val session = HelmSession(helm.client, scope)
            try {
                session.chat.threadId = "hermes-fixture"
                session.chat.running = true
                session.steerWaitMs = 100
                var accepted = false
                session.steer("Please keep it brief", onAccepted = { accepted = true })
                withTimeout(5_000) { while (session.chat.notice == null) delay(10) }
                assertFalse(accepted)
                assertEquals(NoticeKind.NotSteerable, session.chat.notice?.kind)
                assertTrue(session.chat.items.isEmpty())
                assertTrue(helm.calls("turn/steer").isEmpty())
            } finally { session.close(); scope.cancel() }
        }
    }

    @Test fun presenceRefreshKeepsOfflineMetadataWithoutLoadingHistory() = withLaptopSessions(true) { runBlocking {
        LoopbackHelm { _, _, _ -> 200 to """{"sessions":[],"desktop":{"stale":true,"listedAt":1234,"laptopConnected":false}}""" }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            val session = HelmSession(helm.client, scope)
            try {
                session.refreshPresence()
                assertTrue(session.sessionsStale)
                assertEquals(false, session.laptopConnected)
                assertEquals(1234L, session.sessionsListedAt)
                assertTrue(session.laptopUnavailable)
                assertTrue(helm.calls("thread/list").isEmpty())
            } finally { session.close(); scope.cancel() }
        }
    } }

    @Test fun nonTurnNoticesNameTheFailingOperation() {
        for (kind in listOf(NoticeKind.Connection, NoticeKind.Loading, NoticeKind.Attachment, NoticeKind.Action)) {
            assertNotEquals("Turn failed", noticeCopy(kind).title)
        }
    }
}
