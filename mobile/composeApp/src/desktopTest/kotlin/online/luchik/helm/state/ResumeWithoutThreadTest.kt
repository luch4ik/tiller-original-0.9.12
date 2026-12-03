package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.concurrent.Executors
import kotlinx.coroutines.runBlocking
import online.luchik.helm.net.HelmClient
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

/**
 * `thread/resume` answering without `result.thread` is a legitimate empty transcript, not a timeout.
 * `withTimeoutOrNull` conflated the two and showed "Conversation loading timed out" for a thread the
 * helm had answered about instantly (AUDIT-2026-09-20, Low/Compose, Session.kt:698).
 */
class ResumeWithoutThreadTest {
    @Test
    fun aResumeWithoutAThreadOpensAnEmptyConversationWithoutATimeoutNotice() = runBlocking<Unit> {
        val executor = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { exchange ->
                exchange.requestBody.close()
                val body = """{"result":{}}""".encodeToByteArray()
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
            session.openThread("hermes-empty")
            assertEquals("hermes-empty", session.chat.threadId)
            assertFalse(session.chat.hydrating)
            assertNull(session.chat.notice, "an instant null resume is not 'loading timed out': ${session.chat.notice}")
        } finally {
            session.close(); http.close(); server.stop(0); executor.shutdownNow()
        }
    }
}
