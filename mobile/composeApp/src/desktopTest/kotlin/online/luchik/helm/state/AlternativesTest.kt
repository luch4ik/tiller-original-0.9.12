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
 * `tiller/alternatives`: after an upstream capacity/credential failure the helm
 * names proxy models that answered a live ping; a retry replays the failed
 * turn's text on the same thread with `model` pinned.
 */
class AlternativesTest {
    private fun userEcho(threadId: String, id: String, turnId: String, text: String) = HelmEvent(
        seq = 1,
        method = "item/started",
        params = buildJsonObject {
            put("threadId", threadId)
            put("turnId", turnId)
            put("item", buildJsonObject {
                put("id", id)
                put("type", "userMessage")
                put("content", buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", text) }) })
            })
        },
    )

    private fun failed(threadId: String, turnId: String) = HelmEvent(
        seq = 2,
        method = "turn/completed",
        params = buildJsonObject {
            put("threadId", threadId)
            put("turn", buildJsonObject {
                put("id", turnId)
                put("status", "failed")
                put("error", buildJsonObject { put("message", "402 Insufficient Balance") })
            })
        },
    )

    private fun alternatives(threadId: String, turnId: String) = HelmEvent(
        seq = 3,
        method = "tiller/alternatives",
        params = buildJsonObject {
            put("threadId", threadId)
            put("turnId", turnId)
            put("failedModel", "tiller-proxy::gpt-6")
            put("message", "402 Insufficient Balance")
            put("alternatives", buildJsonArray {
                add(buildJsonObject { put("model", "tiller-proxy::claude-opus-5"); put("label", "Opus 5"); put("ms", 812) })
                add(buildJsonObject { put("label", "malformed — no model") })
                add(buildJsonObject { put("model", "tiller-proxy::claude-sonnet-5"); put("label", "Sonnet 5"); put("ms", 640) })
            })
        },
    )

    private val opus = ModelAlternative("tiller-proxy::claude-opus-5", "Opus 5", 812)
    private val sonnet = ModelAlternative("tiller-proxy::claude-sonnet-5", "Sonnet 5", 640)

    @Test fun failedTurnPicksUpAlternativesAndRetryText() {
        val chat = ChatStore()
        chat.resetTo("codex-a", "/tmp")
        chat.apply(userEcho("codex-a", "u1", "t1", "first question"))
        chat.apply(userEcho("codex-a", "u2", "t2", "second question"))
        chat.apply(failed("codex-a", "t2"))
        assertEquals(NoticeKind.Error, chat.notice?.kind)

        chat.apply(alternatives("codex-a", "t2"))
        val notice = assertNotNull(chat.notice)
        assertEquals(NoticeKind.Error, notice.kind, "the failure notice is kept, only decorated")
        assertEquals("402 Insufficient Balance", notice.message)
        assertEquals("t2", notice.retryTurnId)
        assertEquals(listOf(opus, sonnet), notice.alternatives, "malformed rows are skipped, order kept")
        assertEquals("second question", chat.retryText(notice.retryTurnId))
        assertEquals("first question", chat.retryText("t1"))
        assertEquals("second question", chat.retryText(null), "no turn id → the latest user message")
    }

    @Test fun alternativesWithoutAPriorNoticeStillSurface() {
        val chat = ChatStore()
        chat.resetTo("codex-a", "/tmp")
        chat.apply(alternatives("codex-a", "t9"))
        val notice = assertNotNull(chat.notice)
        assertEquals(NoticeKind.Error, notice.kind)
        assertEquals("402 Insufficient Balance", notice.message)
        assertEquals(listOf(opus, sonnet), notice.alternatives)
        assertNull(chat.retryText("t9"), "nothing typed in this thread → nothing to retry")
    }

    @Test fun alternativesForAnotherThreadAreIgnored() {
        val chat = ChatStore()
        chat.resetTo("codex-a", "/tmp")
        chat.apply(userEcho("codex-a", "u1", "t1", "hello"))
        chat.apply(failed("codex-a", "t1"))
        chat.apply(alternatives("codex-b", "t1"))
        val notice = assertNotNull(chat.notice)
        assertTrue(notice.alternatives.isEmpty(), "a foreign thread's alternatives must not decorate this notice")
        assertNull(notice.retryTurnId)
    }

    @Test fun contextNoticeIsNotHijackedByAlternatives() {
        val chat = ChatStore()
        chat.resetTo("codex-a", "/tmp")
        chat.notice = Notice(NoticeKind.Context, "context full")
        chat.apply(alternatives("codex-a", "t1"))
        val notice = assertNotNull(chat.notice)
        assertEquals(NoticeKind.Error, notice.kind, "a non-upstream notice is replaced, not decorated")
        assertEquals(listOf(opus, sonnet), notice.alternatives)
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
        // A stored thread would be restored over the test's thread mid-flight.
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

    @Test fun retryWithReplaysTheTextOnTheSameThreadWithTheModel() = runBlocking {
        withSession { session, loopback ->
            session.chat.resetTo("codex-a", "/tmp")
            session.chat.apply(userEcho("codex-a", "u1", "t1", "hello there"))
            session.chat.apply(failed("codex-a", "t1"))
            session.chat.apply(alternatives("codex-a", "t1"))
            val jumps = session.chat.jumpToLatest

            session.retryWith(session.chat.notice!!.alternatives.first())
            assertNull(session.chat.notice, "the notice clears the moment a retry is chosen")
            withTimeout(5_000) { while (session.attachmentSending) delay(10) }

            val params = loopback.turnStarts.single()
            assertEquals("codex-a", params["threadId"]?.jsonPrimitive?.content, "same thread, no fork")
            assertEquals("tiller-proxy::claude-opus-5", params["model"]?.jsonPrimitive?.content)
            val text = params["input"]?.jsonArray?.single()?.jsonObject?.get("text")?.jsonPrimitive?.content
            assertEquals("hello there", text, "the failed turn's text is replayed verbatim")
            assertEquals("Opus 5", session.chat.routeLabel, "the header follows the pinned model")
            assertEquals("hello there", session.chat.items.last().text, "the retry echoes as a fresh user row")
            assertEquals(jumps + 1, session.chat.jumpToLatest)
        }
    }

    @Test fun retryWithOnEngineThreadsStillPinsTheModel() = runBlocking {
        withSession { session, loopback ->
            session.chat.resetTo("hermes-a", "/tmp")
            session.chat.apply(userEcho("hermes-a", "u1", "t1", "via hermes"))
            session.chat.apply(failed("hermes-a", "t1"))
            session.chat.apply(alternatives("hermes-a", "t1"))
            session.retryWith(session.chat.notice!!.alternatives.last())
            withTimeout(5_000) { while (session.attachmentSending) delay(10) }
            val params = loopback.turnStarts.single()
            assertEquals("tiller-proxy::claude-sonnet-5", params["model"]?.jsonPrimitive?.content)
            assertEquals("via hermes", params["input"]?.jsonArray?.single()?.jsonObject?.get("text")?.jsonPrimitive?.content)
        }
    }

    @Test fun retryWithNothingToReplayExplainsItself() = runBlocking {
        withSession { session, loopback ->
            session.chat.resetTo("codex-a", "/tmp")
            session.chat.apply(alternatives("codex-a", "t1"))
            session.retryWith(session.chat.notice!!.alternatives.first())
            assertEquals(NoticeKind.Action, session.chat.notice?.kind)
            assertEquals("Nothing to retry in this thread.", session.chat.notice?.message)
            delay(200)
            assertTrue(loopback.turnStarts.isEmpty(), "no turn is started without text")
        }
    }

    @Test fun ownSendRequestsAJumpToTheLatestRow() = runBlocking {
        withSession { session, _ ->
            session.chat.threadId = "hermes-synthetic"
            val before = session.chat.jumpToLatest
            session.send("synthetic jump")
            withTimeout(5_000) { while (session.attachmentSending) delay(10) }
            assertEquals(before + 1, session.chat.jumpToLatest, "the operator's own send asks the list for the newest row")
        }
    }
}
