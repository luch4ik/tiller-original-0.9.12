package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import online.luchik.helm.FilePickResult
import online.luchik.helm.PickedFile
import online.luchik.helm.net.HelmClient
import kotlin.test.*

class AttachmentRetryTest {
    @Test fun failedUploadRetainsBytesForRetryAndNewThreadClearsIt() = runBlocking {
        val requests = AtomicInteger()
        val received = mutableListOf<ByteArray>()
        val bytes = "synthetic retry fixture".toByteArray()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/upload") { exchange ->
            exchange.use {
                received += it.requestBody.readBytes()
                val first = requests.incrementAndGet() == 1
                val body = (if (first) "{\"error\":\"Synthetic upload failure\"}"
                    else "{\"path\":\"/tmp/tiller-retry.txt\"}").toByteArray()
                it.responseHeaders.add("Content-Type", "application/json")
                it.sendResponseHeaders(if (first) 503 else 200, body.size.toLong())
                it.responseBody.write(body)
            }
        }
        server.start()
        val http = HttpClient(OkHttp)
        // Confine session state and assertions to this runBlocking event loop.
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val session = HelmSession(HelmClient(http, "http://127.0.0.1:${server.address.port}", "test-token"), scope)
            session.attachFiles(FilePickResult(listOf(PickedFile("retry.txt", bytes))))
            withTimeout(10_000) {
                while (session.pendingAttachments.firstOrNull()?.error == null) delay(10)
            }
            val failed = session.pendingAttachments.single()
            assertNull(failed.path)
            assertTrue(failed.error!!.contains("Synthetic upload failure"))
            session.retryAttachment(failed.id)
            withTimeout(10_000) {
                while (session.pendingAttachments.single().path == null) delay(10)
            }
            assertNull(session.pendingAttachments.single().error)
            assertEquals("/tmp/tiller-retry.txt", session.pendingAttachments.single().path)
            assertEquals(2, requests.get())
            received.forEach { assertContentEquals(bytes, it) }
            session.newThread()
            assertTrue(session.pendingAttachments.isEmpty())
        } finally {
            scope.cancel()
            http.close()
            server.stop(0)
        }
    }
}
