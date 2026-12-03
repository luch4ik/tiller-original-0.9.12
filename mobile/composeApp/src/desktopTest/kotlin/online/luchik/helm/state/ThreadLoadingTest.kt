package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import online.luchik.helm.net.HelmClient
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ThreadLoadingTest {
    @Test
    fun olderVisitCannotOverwriteNewerVisitToSameThread() = runBlocking {
        val firstEntered = kotlinx.coroutines.CompletableDeferred<Unit>()
        val releaseFirst = java.util.concurrent.CountDownLatch(1)
        val requests = java.util.concurrent.atomic.AtomicInteger()
        val executor = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/api/rpc") { exchange ->
                exchange.requestBody.close()
                val visit = requests.incrementAndGet()
                if (visit == 1) {
                    firstEntered.complete(Unit)
                    releaseFirst.await(5, java.util.concurrent.TimeUnit.SECONDS)
                }
                val body = """{"result":{"thread":{"id":"hermes-race","name":"visit-$visit","turns":[]}}}""".encodeToByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(200, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
            this.executor = executor
            start()
        }
        val http = HttpClient(OkHttp)
        val session = HelmSession(HelmClient(http, "http://127.0.0.1:${server.address.port}", "test"), this)
        try {
            val first = launch { session.openThread("hermes-race") }
            kotlinx.coroutines.withTimeout(5000) { firstEntered.await() }
            session.newThread()
            session.openThread("hermes-race")
            assertEquals("visit-2", session.chat.threadName)
            releaseFirst.countDown()
            first.join()
            assertEquals("visit-2", session.chat.threadName)
            assertFalse(session.chat.hydrating)
        } finally {
            releaseFirst.countDown()
            session.close(); http.close(); server.stop(0); executor.shutdownNow()
        }
    }

    @Test
    fun disabledLaptopSessionsNeverRequestPresenceAndFlagHistoryRequest() = runBlocking {
        var presenceRequests = 0
        var historyRequest = ""
        val previous = AppPreferences.showLaptopSessions
        AppPreferences.updateLaptopSessions(false)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { exchange ->
                val request = exchange.requestBody.bufferedReader().use { it.readText() }
                if (exchange.requestURI.path == "/api/claude/sessions") presenceRequests++
                if (exchange.requestURI.path == "/api/rpc") historyRequest = request
                val body = """{"result":{"data":[{"id":"owned-codex","name":"My session","tillerOwned":true}]}}""".encodeToByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(200, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
            start()
        }
        val http = HttpClient(OkHttp)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val session = HelmSession(HelmClient(http, "http://127.0.0.1:" + server.address.port, "test"), scope)
            session.refreshThreads()
            assertEquals(0, presenceRequests)
            assertTrue(historyRequest.contains("\"includeLaptopSessions\":false"))
            assertFalse(session.threadsLoading)
            assertEquals("owned-codex", session.threads.single().id)
            assertTrue(session.threads.single().tillerOwned)
        } finally {
            scope.cancel()
            http.close()
            server.stop(0)
            AppPreferences.updateLaptopSessions(previous)
        }
    }

    @Test
    fun failureStopsLoadingPreservesHistoryAndRetryRecovers() = runBlocking {
        var fail = false
        val executor = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { exchange ->
                val listing = exchange.requestURI.path == "/api/rpc"
                exchange.requestBody.close()
                val body = when {
                    listing && fail -> """{"error":"offline"}"""
                    listing -> """{"result":{"data":[{"id":"hermes-test","name":"Saved chat","updatedAt":1}]}}"""
                    else -> """{"sessions":[]}"""
                }.encodeToByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(if (listing && fail) 503 else 200, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
            this.executor = executor
            start()
        }
        val http = HttpClient(OkHttp)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val session = HelmSession(HelmClient(http, "http://127.0.0.1:" + server.address.port, "test"), scope)
            session.refreshThreads()
            assertTrue(session.threadsLoaded)
            assertFalse(session.threadsLoading)
            assertEquals("Saved chat", session.threads.single().title)
            fail = true
            session.refreshThreads()
            assertTrue(session.threadsLoaded)
            assertFalse(session.threadsLoading)
            assertNotNull(session.threadsError)
            assertEquals("Saved chat", session.threads.single().title)
            fail = false
            session.refreshThreads()
            assertNull(session.threadsError)
            assertFalse(session.threadsLoading)
        } finally {
            scope.cancel()
            http.close()
            server.stop(0)
            executor.shutdownNow()
        }
    }
}
