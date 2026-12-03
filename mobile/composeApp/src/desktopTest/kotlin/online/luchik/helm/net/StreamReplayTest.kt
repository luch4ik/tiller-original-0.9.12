package online.luchik.helm.net

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.Collections
import java.util.concurrent.Executors
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/**
 * The replay cursor moves only once the collector applied an event. Leaving the app mid-stream
 * cancels the collection with frames still buffered between the reader and the collector; a
 * cursor the reader had moved past them told the helm never to replay them (2026-10-24 audit:
 * a truncated reply, or a "Working…" whose `turn/completed` was among them).
 */
class StreamReplayTest {
    /** A helm that streams seq 11..15 after `ready 10`, and replays whatever comes after a cursor. */
    private class FakeHelm : AutoCloseable {
        val presented: MutableList<String?> = Collections.synchronizedList(mutableListOf())
        val queries: MutableList<String?> = Collections.synchronizedList(mutableListOf())
        val presenceReports: MutableList<String> = Collections.synchronizedList(mutableListOf())
        private val executor = Executors.newCachedThreadPool()
        private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/api/presence") { exchange ->
                presenceReports += exchange.requestBody.bufferedReader().use { it.readText() }
                exchange.sendResponseHeaders(204, -1)
                exchange.close()
            }
            createContext("/api/events") { exchange ->
                val last = exchange.requestHeaders.getFirst("Last-Event-ID")
                presented += last
                queries += exchange.requestURI.rawQuery
                fun event(seq: Long) = "id: $seq\ndata: {\"seq\":$seq,\"method\":\"item/test\",\"params\":{\"threadId\":\"t\"}}\n\n"
                val body = buildString {
                    val from = last?.toLongOrNull()
                    if (from == null) {
                        append("event: ready\ndata: {\"seq\":10,\"bootId\":\"boot-a\"}\n\n")
                        for (seq in 11L..15L) append(event(seq))
                    } else {
                        for (seq in (from + 1)..15L) append(event(seq))
                        append("event: ready\ndata: {\"seq\":15,\"bootId\":\"boot-a\"}\n\n")
                    }
                }.encodeToByteArray()
                exchange.responseHeaders.add("content-type", "text/event-stream")
                exchange.sendResponseHeaders(200, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
            this.executor = executor
            start()
        }
        val http = HttpClient(OkHttp)
        val client = HelmClient(http, "http://127.0.0.1:${server.address.port}", "test")

        override fun close() {
            http.close()
            server.stop(0)
            executor.shutdownNow()
        }
    }

    @Test fun whatACancelledCollectionNeverAppliedIsReplayedToTheNextOne() = runBlocking {
        FakeHelm().use { helm ->
            val applied = Collections.synchronizedList(mutableListOf<Long>())
            suspend fun collectUntil(last: Long) {
                val done = CompletableDeferred<Unit>()
                val job = launch {
                    helm.client.events { }.collect { event ->
                        applied += event.seq
                        // The app leaves the foreground right after this event was applied:
                        // whatever the reader buffered behind it is dropped with the collection.
                        if (event.seq == last) { done.complete(Unit); currentCoroutineContext().cancel() }
                    }
                }
                withTimeout(10_000) { done.await() }
                job.join()
            }
            collectUntil(12)
            assertEquals(listOf(11L, 12L), applied.toList())
            collectUntil(15)
            assertEquals(listOf(null, "12"), helm.presented.toList(), "the next connection resumes after what was applied")
            assertEquals((11L..15L).toList(), applied.toList(), "nothing lost, nothing applied twice")
        }
    }

    /**
     * The desktop app's stream stays open while nobody looks at it: it names itself and says
     * whether the owner is at it, so an idle desktop no longer silences turn notifications on the
     * phone. A client that does not say (phones) keeps the bare URL the installed app uses.
     */
    @Test fun aClientThatReportsPresenceNamesItselfOnTheStream() = runBlocking {
        FakeHelm().use { helm ->
            suspend fun firstEvent() {
                val done = CompletableDeferred<Unit>()
                val job = launch {
                    helm.client.events { }.collect { done.complete(Unit); currentCoroutineContext().cancel() }
                }
                withTimeout(10_000) { done.await() }
                job.join()
            }
            try {
                firstEvent()
                assertEquals(null, helm.queries.last(), "a client that does not say sends what 0.9.4 sends")

                online.luchik.helm.OwnerPresence.watching.value = false
                firstEvent()
                val query = helm.queries.last().orEmpty()
                val client = Regex("client=(native-[0-9a-f]{24})").find(query)?.groupValues?.get(1)
                kotlin.test.assertNotNull(client, query)
                kotlin.test.assertTrue(query.contains("visible=0"), query)

                helm.client.reportPresence(true)
                val report = kotlinx.serialization.json.Json.parseToJsonElement(helm.presenceReports.single()) as kotlinx.serialization.json.JsonObject
                assertEquals(client, (report["client"] as kotlinx.serialization.json.JsonPrimitive).content, "the same name the stream carries")
                assertEquals("true", (report["visible"] as kotlinx.serialization.json.JsonPrimitive).content)
            } finally {
                online.luchik.helm.OwnerPresence.watching.value = null
            }
        }
    }

    @Test fun theAppliedCursorFollowsItsReadersVerdict() {
        val cursor = StreamCursor()
        cursor.follow(StreamReady(seq = 10, bootId = "boot-a", resync = false), stale = false)
        assertEquals(10, cursor.lastSeq, "a first connection starts at the helm's position")
        cursor.seen(40)
        cursor.follow(StreamReady(seq = 41, bootId = "boot-a", resync = false), stale = false)
        assertEquals(40, cursor.lastSeq, "a complete replay leaves it where the applied events put it")
        cursor.follow(StreamReady(seq = 3, bootId = "boot-b", resync = false), stale = true)
        assertEquals(3, cursor.lastSeq, "a restart moves it to the new boot")
        assertEquals("boot-b", cursor.bootId)
        assertFalse(cursor.ready(StreamReady(seq = 9, bootId = "boot-b", resync = false)))
    }
}
