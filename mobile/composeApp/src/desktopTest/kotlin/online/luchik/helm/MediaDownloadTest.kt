package online.luchik.helm

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.*
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.MediaFetchResult
import kotlin.test.*

class MediaDownloadTest {
    @Test fun previewCachesAreScopedToTheAuthenticatedClientNotJustTheHostPath() {
        val http = HttpClient(OkHttp)
        try {
            val first = HelmClient(http, "http://same-host.test", "first-private-token")
            val second = HelmClient(http, "http://same-host.test", "second-private-token")
            val path = "/tmp/generated.png"
            assertEquals(first.mediaCacheKey(path), first.mediaCacheKey(path))
            assertNotEquals(first.mediaCacheKey(path), second.mediaCacheKey(path))
            assertNotEquals(first.mediaCacheKey(path), first.mediaCacheKey("/tmp/other.png"))
            assertFalse(first.mediaCacheKey(path).contains("first-private-token"))
        } finally { http.close() }
    }

    @Test fun uploadedPhotoAboveOldSixteenMbLimitLoads() = runBlocking {
        val bytes = ByteArray(17_000_000) { 7 }
        serve({ e ->
            e.sendResponseHeaders(200, bytes.size.toLong()); e.responseBody.write(bytes)
        }) { client ->
            assertContentEquals(bytes, assertIs<MediaFetchResult.Loaded>(
                client.fetchMediaResult("/state/.config/uploads/photo.jpg", MAX_ATTACHMENT_BYTES.toLong()),
            ).bytes)
        }
    }
    private suspend fun serve(handler: (HttpExchange) -> Unit, check: suspend (HelmClient) -> Unit) {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val executor = Executors.newCachedThreadPool { work -> Thread(work).apply { isDaemon = true } }
        server.executor = executor
        server.createContext("/api/fs/media") { exchange ->
            try { handler(exchange) } catch (_: InterruptedException) { } finally { exchange.close() }
        }
        server.start()
        val http = HttpClient(OkHttp)
        try { check(HelmClient(http, "http://127.0.0.1:${server.address.port}", "test-bearer")) }
        finally { http.close(); server.stop(0); executor.shutdownNow() }
    }

    @Test fun authenticatedBytesAtTheExactLimitAreAccepted() = runBlocking {
        val bytes = ByteArray(1024) { (it % 251).toByte() }
        val authorized = AtomicBoolean(false)
        serve({ e ->
            authorized.set(e.requestHeaders.getFirst("Authorization") == "Bearer test-bearer" &&
                java.net.URLDecoder.decode(e.requestURI.rawQuery, Charsets.UTF_8) == "path=/tmp/demo file.png")
            e.sendResponseHeaders(200, bytes.size.toLong()); e.responseBody.write(bytes)
        }) { client ->
            assertContentEquals(bytes, assertIs<MediaFetchResult.Loaded>(client.fetchMediaResult("/tmp/demo file.png", 1024)).bytes)
            assertTrue(authorized.get())
        }
    }

    @Test fun declaredOversizeIsRejectedBeforeTheBodyArrives() = runBlocking {
        serve({ e -> e.sendResponseHeaders(200, 1_000_000); Thread.sleep(5_000) }) { client ->
            val result = withTimeout(2_000) { client.fetchMediaResult("/tmp/large.mp4", 1024) }
            assertTrue(assertIs<MediaFetchResult.Unavailable>(result).message.contains("1024 bytes"))
        }
    }

    @Test fun chunkedOversizeIsRejectedBeforeTheStreamFinishes() = runBlocking {
        serve({ e ->
            e.sendResponseHeaders(200, 0) // chunked, no Content-Length
            e.responseBody.write(ByteArray(8192)); e.responseBody.flush(); Thread.sleep(5_000)
        }) { client ->
            val result = withTimeout(2_000) { client.fetchMediaResult("/tmp/large.mp4", 1024) }
            assertTrue(assertIs<MediaFetchResult.Unavailable>(result).message.contains("1024 bytes"))
        }
    }

    @Test fun httpErrorsKeepStatusWithoutLeakingResponseBodies() = runBlocking {
        for (status in listOf(401, 403, 404, 503)) {
            serve({ e ->
                val bytes = "private upstream diagnostic".toByteArray()
                e.sendResponseHeaders(status, bytes.size.toLong()); e.responseBody.write(bytes)
            }) { client ->
                val message = assertIs<MediaFetchResult.Unavailable>(client.fetchMediaResult("/tmp/missing")).message
                assertFalse(message.contains("private upstream"))
                assertTrue(when (status) {
                    401 -> message.contains("session expired")
                    403 -> message.contains("denied")
                    404 -> message.contains("no longer available")
                    else -> message.contains("HTTP 503")
                })
            }
        }
    }

    @Test fun cancellationDoesNotBecomeAnUnavailablePreview() = runBlocking {
        val started = CountDownLatch(1)
        val returned = AtomicBoolean(false)
        serve({ e ->
            e.sendResponseHeaders(200, 0); e.responseBody.write(byteArrayOf(1)); e.responseBody.flush()
            started.countDown(); Thread.sleep(5_000)
        }) { client ->
            val fetch = launch { client.fetchMediaResult("/tmp/slow"); returned.set(true) }
            withContext(Dispatchers.IO) { assertTrue(started.await(3, TimeUnit.SECONDS)) }
            fetch.cancelAndJoin()
            assertFalse(returned.get(), "Cancellation must propagate instead of returning a result")
        }
    }
}
