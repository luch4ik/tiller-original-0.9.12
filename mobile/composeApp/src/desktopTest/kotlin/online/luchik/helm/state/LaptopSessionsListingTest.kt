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
import kotlinx.coroutines.runBlocking
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.HelmError
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * `/api/claude/sessions` failures must be visible, not an empty list (AUDIT-2026-09-20, device matrix
 * flow 15: the phone showed no "Live on laptop" group while the helm returned live rows, and the client
 * swallowed every failure into `emptyList()`).
 */
class LaptopSessionsListingTest {
    private class Fixture(val handler: (path: String) -> Pair<Int, String>) : AutoCloseable {
        val executor = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { exchange ->
                exchange.requestBody.close()
                val (status, body) = handler(exchange.requestURI.path)
                val bytes = body.encodeToByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(status, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            this.executor = executor
            start()
        }
        val http = HttpClient(OkHttp)
        val client = HelmClient(http, "http://127.0.0.1:" + server.address.port, "test")
        override fun close() { http.close(); server.stop(0); executor.shutdownNow() }
    }

    private val good = """{"id":"claude-aaaa1111","sessionId":"aaaa1111","title":"fable ~/tiller","cwd":"/home/x/tiller","updatedAt":1700000000,"live":{"kind":"interactive","state":"idle","wrapper":"fable"},"detached":false}"""
    private val detached = """{"id":"claude-bbbb2222","sessionId":"bbbb2222","title":"codex lane","updatedAt":1700000001,"detached":true}"""

    @Test
    fun aNonSuccessStatusUsesTheServersExplanationInsteadOfAnEmptyList() = runBlocking<Unit> {
        Fixture { path -> if (path == "/api/claude/sessions") 502 to """{"error":"upstream"}""" else 200 to "{}" }.use { fx ->
            val err = assertFailsWith<HelmError> { fx.client.listClaudeSessions() }
            assertEquals("upstream", err.message)
        }
    }

    @Test
    fun aTwoHundredWithoutSessionsIsAContractMismatchNotAnEmptyList() = runBlocking<Unit> {
        Fixture { path -> if (path == "/api/claude/sessions") 200 to """{"headedAgents":[]}""" else 200 to "{}" }.use { fx ->
            val err = assertFailsWith<HelmError> { fx.client.listClaudeSessions() }
            assertTrue(err.message!!.contains("sessions[]"), err.message!!)
        }
    }

    @Test
    fun anUnreadableBodyThrowsRatherThanBlankingTheList() = runBlocking<Unit> {
        Fixture { path -> if (path == "/api/claude/sessions") 200 to "<html>gateway</html>" else 200 to "{}" }.use { fx ->
            assertFailsWith<Exception> { fx.client.listClaudeSessions() }
        }
    }

    @Test
    fun rowsThatDoNotParseAreSkippedAndTheRestLand() = runBlocking<Unit> {
        val body = """{"sessions":[$good,"garbage",null,{"noid":true},7,$detached]}"""
        Fixture { path -> if (path == "/api/claude/sessions") 200 to body else 200 to "{}" }.use { fx ->
            val rows = fx.client.listClaudeSessions()
            assertEquals(listOf("claude-aaaa1111", "claude-bbbb2222"), rows.map { it.id })
            val headed = rows[0]
            assertTrue(headed.live && !headed.detached && headed.running)
            assertEquals("fable", headed.wrapper)
            assertEquals("idle", headed.liveState)
            assertEquals("/home/x/tiller", headed.cwd)
            val bg = rows[1]
            assertFalse(bg.live); assertTrue(bg.detached && bg.running)
        }
    }

    @Test
    fun sessionSurfacesTheFailureKeepsTheLastListAndClearsOnRecovery() = runBlocking<Unit> {
        var fail = false
        val previous = AppPreferences.showLaptopSessions
        AppPreferences.updateLaptopSessions(true)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        Fixture { path ->
            when {
                path == "/api/claude/sessions" && fail -> 503 to """{"error":"tmux inventory stalled"}"""
                path == "/api/claude/sessions" -> 200 to """{"sessions":[$good]}"""
                path == "/api/rpc" -> 200 to """{"result":{"data":[{"id":"hermes-1","name":"Saved chat","updatedAt":1}]}}"""
                else -> 200 to "{}"
            }
        }.use { fx ->
            try {
                val session = HelmSession(fx.client, scope)
                session.refreshThreads()
                assertEquals(listOf("claude-aaaa1111"), session.sessions.map { it.id })
                assertNull(session.sessionsError)
                assertNull(session.threadsError)

                fail = true
                session.refreshThreads()
                val error = assertNotNull(session.sessionsError, "a 503 on the presence call is said out loud")
                assertEquals("tmux inventory stalled", error)
                assertEquals(listOf("claude-aaaa1111"), session.sessions.map { it.id }, "the last known list is kept")
                assertNull(session.threadsError, "history loaded fine; its own notice stays quiet")
                assertEquals("Saved chat", session.threads.single().title)

                fail = false
                session.refreshThreads()
                assertNull(session.sessionsError, "a successful fetch clears the notice")

                fail = true
                session.refreshThreads()
                assertNotNull(session.sessionsError)
                session.setLaptopSessionsEnabled(false)
                assertNull(session.sessionsError, "turning laptop sessions off retires the notice")
                assertTrue(session.sessions.isEmpty())
            } finally {
                scope.cancel()
                AppPreferences.updateLaptopSessions(previous)
            }
        }
    }
}
