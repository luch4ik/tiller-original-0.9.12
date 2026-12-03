package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.Collections
import java.util.concurrent.Executors
import kotlinx.coroutines.*
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.HelmEvent
import kotlin.test.*

/**
 * A user bubble's delivery stage and the replace-on-retry contract: the
 * owner's hermes message was shown three times after a 402 → "Resend now" →
 * "Retry with GPT-5.6". A failed message is replaced by its retry, and the
 * bubble says where it stands (sending… / sent / failed · tap to retry).
 */
class DeliveryStageTest {
    private fun turnStarted(threadId: String, turnId: String) = HelmEvent(
        seq = 1,
        method = "turn/started",
        params = buildJsonObject {
            put("threadId", threadId)
            put("turn", buildJsonObject { put("id", turnId) })
        },
    )

    private fun turnCompleted(threadId: String, turnId: String, status: String) = HelmEvent(
        seq = 2,
        method = "turn/completed",
        params = buildJsonObject {
            put("threadId", threadId)
            put("turn", buildJsonObject {
                put("id", turnId)
                put("status", status)
                if (status == "failed") put("error", buildJsonObject { put("message", "402 Insufficient Balance") })
            })
        },
    )

    private fun alternatives(threadId: String, turnId: String) = HelmEvent(
        seq = 3,
        method = "tiller/alternatives",
        params = buildJsonObject {
            put("threadId", threadId)
            put("turnId", turnId)
            put("message", "402 Insufficient Balance")
            put("alternatives", buildJsonArray {
                add(buildJsonObject { put("model", "tiller-proxy::gpt-5.6"); put("label", "GPT-5.6") })
            })
        },
    )

    /** Server-side user echo (codex/claude shape) — hermes never sends one. */
    private fun userEcho(threadId: String, id: String, turnId: String?, text: String, clientId: String? = null) = HelmEvent(
        seq = 4,
        method = if (turnId != null) "item/started" else "item/completed",
        params = buildJsonObject {
            put("threadId", threadId)
            turnId?.let { put("turnId", it) }
            put("item", buildJsonObject {
                put("id", id)
                put("type", "userMessage")
                clientId?.let { put("clientId", it) }
                put("content", buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", text) }) })
            })
        },
    )

    private fun agentItem(threadId: String, id: String, turnId: String, text: String) = HelmEvent(
        seq = 5,
        method = "item/started",
        params = buildJsonObject {
            put("threadId", threadId)
            put("turnId", turnId)
            put("item", buildJsonObject { put("id", id); put("type", "agentMessage"); put("text", text) })
        },
    )

    /** What `HelmSession.send` does before the turn is acknowledged. */
    private fun ChatStore.optimisticSend(clientId: String, text: String): ItemState {
        running = true
        val local = ItemState("local-$clientId", "userMessage", buildJsonObject { put("clientId", clientId) })
        local.text = text
        pushLocal(local)
        return local
    }

    private fun ChatStore.userBubbles() = items.filter { it.type == "userMessage" && !it.steered }
    private val ItemState.bubbleText get() = text.ifEmpty { contentText(raw) }

    // ------------------------------------------------------------ store

    @Test fun localEchoIsStampedOnTurnStartedAndFollowsTheTurnToFailure() {
        val chat = ChatStore()
        chat.resetTo("hermes-a", "/tmp")
        val local = chat.optimisticSend("c1", "hello hermes")
        assertEquals(DeliveryStage.Sending, chat.deliveryStage(local), "unacknowledged echo is on its way")

        chat.apply(turnStarted("hermes-a", "t1"))
        assertEquals("t1", local.turnId, "the optimistic echo takes the turn that carries it")
        assertEquals(DeliveryStage.Sent, chat.deliveryStage(local))

        chat.apply(turnCompleted("hermes-a", "t1", "failed"))
        assertEquals("failed", local.turnStatus, "a failed turn reaches the bubble it carried")
        assertEquals(DeliveryStage.Failed, chat.deliveryStage(local))
        assertEquals(NoticeKind.Error, chat.notice?.kind)
        assertSame(local, chat.failedUserItem("t1"))
        assertSame(local, chat.failedUserItem(null), "no turn id → the newest failed message")
    }

    @Test fun answeredBubbleStaysClean() {
        val chat = ChatStore()
        chat.resetTo("hermes-a", "/tmp")
        val local = chat.optimisticSend("c1", "hello")
        chat.apply(turnStarted("hermes-a", "t1"))
        chat.apply(agentItem("hermes-a", "a1", "t1", "hi"))
        chat.apply(turnCompleted("hermes-a", "t1", "completed"))
        assertEquals(DeliveryStage.Done, chat.deliveryStage(local))
        assertNull(chat.failedUserItem(null), "nothing failed, nothing to retry")
    }

    @Test fun serverEchoSwapKeepsTheStampedTurn() {
        val chat = ChatStore()
        chat.resetTo("claude-a", "/tmp")
        val local = chat.optimisticSend("c1", "hello claude")
        chat.apply(turnStarted("claude-a", "t1"))
        // claude.ts echoes via item/completed without a turnId, after turn/started.
        chat.apply(userEcho("claude-a", "t1-user", null, "hello claude", clientId = "c1"))
        assertEquals(1, chat.userBubbles().size, "the echo replaces its optimistic twin")
        assertSame(local, chat.byId("t1-user"))
        assertEquals("t1", local.turnId, "the swap does not lose the turn stamp")
        assertEquals(DeliveryStage.Sent, chat.deliveryStage(local))

        chat.apply(turnCompleted("claude-a", "t1", "failed"))
        assertEquals(DeliveryStage.Failed, chat.deliveryStage(local))
        chat.dropFailedTurn(local)
        assertTrue(chat.items.isEmpty())
        assertNull(chat.byId("t1-user"), "the server-id key goes with the row")
        assertNull(chat.byId("local-c1"))
    }

    @Test fun turnStartedOnlyClaimsThisClientsOwnEchoes() {
        val chat = ChatStore()
        chat.resetTo("claude-a", "/tmp")
        // A message another client sent, echoed without a turn id, then a later foreign turn.
        chat.apply(userEcho("claude-a", "u-web", null, "from the web"))
        chat.apply(turnStarted("claude-a", "t-foreign"))
        assertNull(chat.byId("u-web")?.turnId, "a foreign turn must not claim an old server row")
        assertEquals(DeliveryStage.Done, chat.deliveryStage(chat.byId("u-web")!!))
        // A steer rides inside a turn and is never the message a turn opens with.
        val steer = ItemState("local-s1", "userMessage", null).apply { steered = true; text = "steer" }
        chat.pushLocal(steer)
        chat.apply(turnStarted("claude-a", "t2"))
        assertNull(steer.turnId)
        assertEquals(DeliveryStage.Done, chat.deliveryStage(steer))
    }

    @Test fun dropFailedTurnLeavesNoBubbleAndSparesAnsweredTurns() {
        val chat = ChatStore()
        chat.resetTo("codex-a", "/tmp")
        chat.apply(userEcho("codex-a", "u1", "t1", "first"))
        chat.apply(agentItem("codex-a", "a1", "t1", "answer one"))
        chat.apply(turnStarted("codex-a", "t1"))
        chat.apply(turnCompleted("codex-a", "t1", "completed"))
        chat.apply(userEcho("codex-a", "u2", "t2", "second"))
        chat.apply(turnStarted("codex-a", "t2"))
        chat.apply(agentItem("codex-a", "a2", "t2", ""))
        chat.activeItemId = "a2"
        chat.apply(turnCompleted("codex-a", "t2", "failed"))
        chat.tailStart = 4 // as if all four rows came from hydration

        val failed = assertNotNull(chat.failedUserItem("t2"))
        assertEquals("u2", failed.id)
        chat.dropFailedTurn(failed)

        assertEquals(listOf("u1", "a1"), chat.items.map { it.id }, "the failed turn goes whole; the answered one stays")
        assertNull(chat.byId("u2")); assertNull(chat.byId("a2"))
        assertNotNull(chat.byId("a1"))
        assertEquals(2, chat.tailStart, "the hydrated boundary moves with the removed rows")
        assertNull(chat.activeItemId, "focus cannot point at a dropped row")
        assertNull(chat.failedUserItem(null))
        // Dropping again is a no-op.
        chat.dropFailedTurn(failed)
        assertEquals(2, chat.items.size)
    }

    @Test fun stageDerivationTable() {
        data class Case(val id: String, val turnId: String?, val turnStatus: String?, val running: Boolean, val active: String?, val expect: DeliveryStage)
        val cases = listOf(
            Case("local-1", null, null, true, null, DeliveryStage.Sending),
            Case("local-1", null, null, false, null, DeliveryStage.Failed), // the send never got a turn
            Case("local-1", "t1", null, true, "t1", DeliveryStage.Sent),
            Case("local-1", "t1", null, true, "t2", DeliveryStage.Done), // a later turn is running
            Case("local-1", "t1", null, false, null, DeliveryStage.Done), // ended without a status
            Case("local-1", "t1", "failed", false, null, DeliveryStage.Failed),
            Case("local-1", "t1", "failed", true, "t2", DeliveryStage.Failed), // stays failed while another turn runs
            Case("local-1", "t1", "completed", false, null, DeliveryStage.Done),
            Case("local-1", "t1", "interrupted", false, null, DeliveryStage.Done),
            Case("srv-1", null, null, true, "t1", DeliveryStage.Done), // a server row no turn claimed
            Case("srv-1", null, null, false, null, DeliveryStage.Done),
            Case("srv-1", "t1", null, true, "t1", DeliveryStage.Sent),
            Case("srv-1", "t1", "failed", false, null, DeliveryStage.Failed),
            Case("srv-1", "t1", "completed", false, null, DeliveryStage.Done),
        )
        cases.forEach { case ->
            val chat = ChatStore()
            chat.running = case.running
            chat.activeTurnId = case.active
            val item = ItemState(case.id, "userMessage", null).apply {
                turnId = case.turnId
                turnStatus = case.turnStatus
            }
            assertEquals(case.expect, chat.deliveryStage(item), "$case")
        }
        val chat = ChatStore()
        chat.running = true
        assertEquals(DeliveryStage.Done, chat.deliveryStage(ItemState("a1", "agentMessage", null)), "only user bubbles carry a stage")
        assertEquals(
            DeliveryStage.Done,
            chat.deliveryStage(ItemState("local-s", "userMessage", null).apply { steered = true }),
            "steers ride inside another message's turn",
        )
    }

    // ------------------------------------------------------------ session

    /** Loopback `/api/rpc` that answers everything with an empty result and records `turn/start` params. */
    private class Loopback {
        val turnStarts = Collections.synchronizedList(mutableListOf<JsonObject>())
        val executor = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/api/rpc") { exchange ->
                val request = Json.parseToJsonElement(exchange.requestBody.bufferedReader().use { it.readText() }).jsonObject
                if (request["method"]?.jsonPrimitive?.content == "turn/start") {
                    turnStarts += request["params"]?.jsonObject ?: JsonObject(emptyMap())
                }
                val body = """{"result":{}}""".encodeToByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(200, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
            this.executor = executor
            start()
        }
        val http = HttpClient(OkHttp)
        val baseUrl = "http://127.0.0.1:${server.address.port}"
        fun close() { http.close(); server.stop(0); executor.shutdownNow() }
    }

    private suspend fun withSession(block: suspend (HelmSession, Loopback) -> Unit) = coroutineScope {
        val loopback = Loopback()
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        val oldThreadId = Storage.get("threadId")
        Storage.put("threadId", "")
        try {
            block(HelmSession(HelmClient(loopback.http, loopback.baseUrl, "test"), scope), loopback)
        } finally {
            Storage.put("threadId", oldThreadId.orEmpty())
            scope.cancel()
            loopback.close()
        }
    }

    private suspend fun HelmSession.settle() = withTimeout(5_000) { while (attachmentSending) delay(10) }

    @Test fun firstMessageEchoesBeforeThreadCreationOrNetwork() = runBlocking {
        withSession { session, _ ->
            session.send("show immediately")
            // No suspension: the network coroutine has not had a chance to run.
            val bubble = session.chat.userBubbles().single()
            assertEquals("show immediately", bubble.text)
            assertEquals(DeliveryStage.Sending, session.chat.deliveryStage(bubble))
            assertNull(session.chat.threadId)
        }
    }

    @Test fun existingThreadEchoesSynchronouslyAndOnlyOnce() = runBlocking {
        withSession { session, _ ->
            session.chat.resetTo("hermes-a", "/tmp")
            session.send("show immediately")
            assertEquals(1, session.chat.userBubbles().size)
            session.settle()
            assertEquals(1, session.chat.userBubbles().size)
        }
    }

    /** The owner's exact sequence on a hermes thread: send, 402, resend, retry-with. */
    @Test fun retryOfAFailedHermesMessageShowsOneBubble() = runBlocking {
        withSession { session, loopback ->
            val chat = session.chat
            chat.resetTo("hermes-a", "/tmp")
            session.send("latest message")
            session.settle()
            val first = chat.userBubbles().single()
            assertEquals(DeliveryStage.Sending, chat.deliveryStage(first))
            chat.apply(turnStarted("hermes-a", "t1"))
            assertEquals(DeliveryStage.Sent, chat.deliveryStage(first))
            chat.apply(turnCompleted("hermes-a", "t1", "failed"))
            chat.apply(alternatives("hermes-a", "t1"))
            assertEquals(DeliveryStage.Failed, chat.deliveryStage(first))

            // Long press → Resend now.
            session.resend(first)
            session.settle()
            val second = chat.userBubbles().single()
            assertEquals("latest message", second.text)
            assertNotSame(first, second, "the failed bubble was replaced by the fresh echo")
            assertNull(chat.notice, "the failure notice goes with the failed bubble")
            assertEquals(DeliveryStage.Sending, chat.deliveryStage(second))
            chat.apply(turnStarted("hermes-a", "t2"))
            assertEquals(DeliveryStage.Sent, chat.deliveryStage(second))
            chat.apply(turnCompleted("hermes-a", "t2", "failed"))
            chat.apply(alternatives("hermes-a", "t2"))
            assertEquals(DeliveryStage.Failed, chat.deliveryStage(second))

            // Notice chip → Retry with GPT-5.6.
            session.retryWith(chat.notice!!.alternatives.single())
            session.settle()
            val third = chat.userBubbles().single()
            assertEquals("latest message", third.text)
            assertNotSame(second, third)
            assertEquals(1, chat.items.size, "one bubble for that message, nothing else left over")
            assertEquals(DeliveryStage.Sending, chat.deliveryStage(third))
            chat.apply(turnStarted("hermes-a", "t3"))
            assertEquals(DeliveryStage.Sent, chat.deliveryStage(third))
            chat.apply(agentItem("hermes-a", "a3", "t3", "finally"))
            chat.apply(turnCompleted("hermes-a", "t3", "completed"))
            assertEquals(DeliveryStage.Done, chat.deliveryStage(third), "an answered bubble shows nothing")

            assertEquals(3, loopback.turnStarts.size, "each retry is a real turn")
            assertEquals("tiller-proxy::gpt-5.6", loopback.turnStarts.last()["model"]?.jsonPrimitive?.content)
            loopback.turnStarts.forEach { params ->
                assertEquals("latest message", params["input"]?.jsonArray?.single()?.jsonObject?.get("text")?.jsonPrimitive?.content)
            }
        }
    }

    @Test fun retryWithReplacesTheFailedTurnButKeepsEarlierAnswers() = runBlocking {
        withSession { session, _ ->
            val chat = session.chat
            chat.resetTo("codex-a", "/tmp")
            chat.apply(userEcho("codex-a", "u1", "t1", "first"))
            chat.apply(turnStarted("codex-a", "t1"))
            chat.apply(agentItem("codex-a", "a1", "t1", "answer one"))
            chat.apply(turnCompleted("codex-a", "t1", "completed"))
            chat.apply(userEcho("codex-a", "u2", "t2", "second"))
            chat.apply(turnStarted("codex-a", "t2"))
            chat.apply(agentItem("codex-a", "a2", "t2", ""))
            chat.apply(turnCompleted("codex-a", "t2", "failed"))
            chat.apply(alternatives("codex-a", "t2"))

            session.retryWith(chat.notice!!.alternatives.single())
            session.settle()
            assertEquals(listOf("u1", "a1"), chat.items.dropLast(1).map { it.id }, "the answered turn is untouched")
            val retry = chat.items.last()
            assertEquals("second", retry.text)
            assertTrue(retry.id.startsWith("local-"))
            assertEquals(listOf("first", "second"), chat.userBubbles().map { it.bubbleText }, "exactly one bubble per message")
        }
    }

    @Test fun resendOfAnAnsweredMessageIsAGenuineRepeat() = runBlocking {
        withSession { session, _ ->
            val chat = session.chat
            chat.resetTo("hermes-a", "/tmp")
            session.send("again please")
            session.settle()
            val first = chat.userBubbles().single()
            chat.apply(turnStarted("hermes-a", "t1"))
            chat.apply(agentItem("hermes-a", "a1", "t1", "done"))
            chat.apply(turnCompleted("hermes-a", "t1", "completed"))

            session.resend(first)
            session.settle()
            assertEquals(listOf("again please", "again please"), chat.userBubbles().map { it.text }, "an answered message may be repeated")
            assertNotNull(chat.byId("a1"), "its answer stays")
        }
    }
}
