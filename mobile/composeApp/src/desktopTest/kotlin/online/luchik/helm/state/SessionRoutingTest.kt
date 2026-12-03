package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.HelmEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SessionRoutingTest {
    @Test
    fun resetChatRejectsForeignThreadEvents() {
        val chat = ChatStore()
        chat.resetTo(null, "/fresh")

        chat.apply(
            HelmEvent(
                seq = 1,
                method = "turn/started",
                params = buildJsonObject {
                    put("threadId", "claude-old")
                    put("turn", buildJsonObject { put("id", "late-turn") })
                },
            ),
        )

        assertFalse(chat.running)
        assertEquals(null, chat.activeTurnId)
        assertEquals(null, chat.threadId)
    }

    @Test
    fun skillArgumentsArePreservedInHermesPrompt() {
        assertEquals("use the palgate skill", hermesSkillPrompt("palgate", "  "))
        assertEquals(
            "use codex: fix the build\nthen run tests",
            hermesSkillPrompt("codex", "  fix the build\nthen run tests  "),
        )
    }

    @Test
    fun skillsLeaveHermesThreadsInPlaceAndEscapeCodingEngines() {
        assertFalse(skillNeedsFreshHermesThread("hermes-session-1"))
        assertTrue(skillNeedsFreshHermesThread("claude-session-1"))
        assertTrue(skillNeedsFreshHermesThread("codex-session-1"))
        assertTrue(skillNeedsFreshHermesThread(null))
    }

    @Test
    fun changingAgentEnginesRequiresFreshVisibleThread() {
        val hermes = ModelChoice("hermes-agent", "Hermes", "hermes")
        val claude = ModelChoice("claude-code", "Claude", "claude")
        val native = ModelChoice("gpt-5.6", "GPT-5.6", null)
        val direct = ModelChoice("glm-5.3", "GLM-5.3", "farmproxy")
        val otherDirect = ModelChoice("glm-5.3-air", "GLM-5.3 Air", "farmproxy")

        assertTrue(routeNeedsFreshThread("codex-1", native, hermes))
        assertTrue(routeNeedsFreshThread("hermes-1", hermes, direct))
        assertTrue(routeNeedsFreshThread("hermes-1", hermes, native))
        assertFalse(routeNeedsFreshThread("claude-1", claude, claude))
        assertFalse(routeNeedsFreshThread(null, hermes, hermes))
        assertTrue(routeNeedsFreshThread("hermes-1", hermes, hermes.copy(id = "deepseek-v4.1-flash-expires-on-0910")))
        assertFalse(routeNeedsFreshThread("hermes-1", hermes, hermes))
        assertFalse(routeNeedsFreshThread("codex-1", native, native.copy(id = "gpt-5.5")))
        assertFalse(routeNeedsFreshThread("codex-1", direct, otherDirect))
    }

    @Test
    fun changingCodexProviderRoutesRequiresFreshVisibleThread() {
        val native = ModelChoice("gpt-5.6", "GPT-5.6", null)
        val direct = ModelChoice("glm-5.3", "GLM-5.3", "farmproxy")

        assertTrue(routeNeedsFreshThread("codex-1", native, direct))
        assertTrue(routeNeedsFreshThread("codex-1", direct, native))
    }

    @Test
    fun nonHermesSkillStartsVisibleHermesThreadAndSendsCurrentArguments() = runBlocking {
        val requests = Collections.synchronizedList(mutableListOf<String>())
        val executor = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { exchange ->
                val request = exchange.requestBody.bufferedReader().use { it.readText() }
                val response = if (exchange.requestURI.path == "/api/rpc") {
                    requests += request
                    val method = Json.parseToJsonElement(request).jsonObject["method"]?.jsonPrimitive?.content
                    when (method) {
                        "thread/start" -> """{"result":{"thread":{"id":"hermes-test"}}}"""
                        "thread/list" -> """{"result":{"data":[]}}"""
                        else -> """{"result":{}}"""
                    }
                } else {
                    """{"sessions":[]}"""
                }
                val bytes = response.encodeToByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            this.executor = executor
            start()
        }
        val http = HttpClient(OkHttp)
        val sessionScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val oldThreadId = Storage.get("threadId")

        try {
            val session = HelmSession(
                HelmClient(http, "http://127.0.0.1:${server.address.port}", "test-token"),
                sessionScope,
            )
            session.chat.resetTo("claude-existing", "/tmp")
            session.runSkill(
                Skill("codex", "Delegate coding", "coding"),
                "fix the build\nthen run tests",
            )

            repeat(500) {
                if (requests.none { it.contains("\"method\":\"turn/start\"") }) delay(10)
            }
            assertTrue(
                requests.any { it.contains("\"method\":\"turn/start\"") },
                "turn was not sent; requests=$requests notice=${session.chat.notice}",
            )

            val parsed = requests.map { Json.parseToJsonElement(it).jsonObject }
            val start = parsed.first { it["method"]?.jsonPrimitive?.content == "thread/start" }
            val turn = parsed.first { it["method"]?.jsonPrimitive?.content == "turn/start" }
            assertEquals("hermes", start["params"]?.jsonObject?.get("engine")?.jsonPrimitive?.content)
            assertEquals("hermes-test", session.chat.threadId)
            assertEquals(
                "use codex: fix the build\nthen run tests",
                turn["params"]?.jsonObject
                    ?.get("input")?.jsonArray
                    ?.first()?.jsonObject
                    ?.get("text")?.jsonPrimitive?.content,
            )
        } finally {
            Storage.put("threadId", oldThreadId.orEmpty())
            sessionScope.cancel()
            http.close()
            server.stop(0)
            executor.shutdownNow()
        }
    }

    @Test
    fun staleClaudeStatusCannotRepopulateFreshThread() = runBlocking {
        val requestArrived = CountDownLatch(1)
        val releaseResponse = CountDownLatch(1)
        val executor = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/api/rpc") { exchange ->
                val request = exchange.requestBody.bufferedReader().use { it.readText() }
                val method = Json.parseToJsonElement(request).jsonObject["method"]?.jsonPrimitive?.content
                val response = if (method == "thread/status") {
                    requestArrived.countDown()
                    releaseResponse.await(5, TimeUnit.SECONDS)
                    """{"result":{"readOnly":true,"terminal":{"available":true,"kind":"tmux","label":"old-pane"},"queued":[{"id":"q-old","threadId":"claude-old","clientId":"c-old","text":"old","createdAt":1}]}}"""
                } else {
                    """{"result":{}}"""
                }
                val bytes = response.encodeToByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            this.executor = executor
            start()
        }
        val http = HttpClient(OkHttp)
        val sessionScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val oldThreadId = Storage.get("threadId")

        try {
            val session = HelmSession(
                HelmClient(http, "http://127.0.0.1:${server.address.port}", "test-token"),
                sessionScope,
            )
            session.chat.resetTo("claude-old", "/old")
            val refresh = sessionScope.launch { session.refreshThreadStatus("claude-old") }
            assertTrue(requestArrived.await(2, TimeUnit.SECONDS), "status request did not arrive")

            session.newThread()
            releaseResponse.countDown()
            refresh.join()

            assertEquals(null, session.chat.threadId)
            assertFalse(session.chat.readOnly)
            assertTrue(session.chat.queued.isEmpty())
            assertEquals(null, session.chat.terminal)
        } finally {
            releaseResponse.countDown()
            Storage.put("threadId", oldThreadId.orEmpty())
            sessionScope.cancel()
            http.close()
            server.stop(0)
            executor.shutdownNow()
        }
    }
}
