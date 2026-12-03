package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.Collections
import kotlinx.coroutines.*
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import kotlin.test.*

/** Engine replies that land after the operator navigated must not touch the new conversation. */
class EpochGuardTest {
    @Test fun lateForkReplyDoesNotOpenTheForkedThread() = runBlocking {
        val arrived = CountDownLatch(1)
        val release = CountDownLatch(1)
        val methods = Collections.synchronizedList(mutableListOf<String>())
        val executor = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/api/rpc") { exchange ->
                val request = exchange.requestBody.bufferedReader().use { it.readText() }
                val method = Json.parseToJsonElement(request).jsonObject["method"]?.jsonPrimitive?.content ?: ""
                methods += method
                val body = when (method) {
                    "thread/fork" -> {
                        arrived.countDown()
                        release.await(5, TimeUnit.SECONDS)
                        """{"result":{"thread":{"id":"codex-forked"}}}"""
                    }
                    else -> """{"result":{}}"""
                }.encodeToByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(200, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
            this.executor = executor
            start()
        }
        val http = HttpClient(OkHttp)
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        val oldThreadId = Storage.get("threadId")
        try {
            val session = HelmSession(HelmClient(http, "http://127.0.0.1:${server.address.port}", "test"), scope)
            session.chat.resetTo("codex-a", "/tmp")
            var done = false
            session.forkFrom(ItemState("i1", "agentMessage", null)) { done = true }
            // Suspend, never block: the session's coroutines run on this event loop.
            withTimeout(5_000) { while (arrived.count > 0) delay(10) }
            session.newThread()
            release.countDown()
            withTimeout(5_000) { while (!done) delay(10) }
            assertNull(session.chat.threadId, "the late fork must not open codex-forked")
            assertNull(session.chat.notice)
            assertFalse(methods.contains("thread/resume"), "no resume of the forked thread; methods=$methods")
        } finally {
            release.countDown()
            Storage.put("threadId", oldThreadId.orEmpty())
            scope.cancel()
            http.close()
            server.stop(0)
            executor.shutdownNow()
        }
    }

    @Test fun closeStopsEverythingTheSessionStarted() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val session = HelmSession(HelmClient(HttpClient(OkHttp), "http://127.0.0.1:9", "test"), scope)
            session.close()
            session.close() // idempotent
            assertTrue(scope.isActive, "closing a session never cancels the app scope it was created in")
        } finally {
            scope.cancel()
        }
    }

    @Test fun terminalChangeMarkerIgnoresClocksAndFallsBackWhenAbsent() {
        fun status(json: String) = Json.parseToJsonElement(json) as JsonObject
        val a = terminalChangeMarker(status("""{"readOnly":true,"observedAt":1,"rolloutMtime":100,"rolloutSize":7000}"""))
        val b = terminalChangeMarker(status("""{"readOnly":true,"observedAt":2,"rolloutMtime":100,"rolloutSize":7000}"""))
        val c = terminalChangeMarker(status("""{"readOnly":true,"observedAt":3,"rolloutMtime":101,"rolloutSize":7100}"""))
        assertEquals(a, b, "observedAt alone must not look like a transcript change")
        assertNotEquals(a, c)
        assertNull(terminalChangeMarker(status("""{"readOnly":true,"observedAt":4}""")))
        assertNull(terminalChangeMarker(status("""{"rolloutMtime":null}""")))
    }
}
