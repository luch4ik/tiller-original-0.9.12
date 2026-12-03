package online.luchik.helm.state

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.Collections
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.*
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import kotlin.test.*

/**
 * `tiller/defaultModel`: a retry that completed on an alternative route made
 * the helm pin that route as its default for future threads. The session
 * re-reads the small `routes` catalogue and adopts the new suggestion — unless
 * the operator picked a model by hand on this device.
 */
class DefaultModelTest {
    private val gpt = ModelChoice("tiller-proxy::gpt-5.6", "GPT-5.6", "hermes")
    private val opus = ModelChoice("tiller-proxy::claude-opus-5", "Opus 5", "hermes")
    private val mine = ModelChoice("tiller-proxy::glm-5.3", "GLM-5.3", "hermes")

    private fun modelJson(m: ModelChoice) = buildJsonObject {
        put("id", m.id); put("label", m.label); put("provider", m.provider)
    }.toString()

    private fun defaultModelEvent(model: String) = buildJsonObject {
        put("seq", 7)
        put("method", "tiller/defaultModel")
        put("params", buildJsonObject {
            put("model", model)
            put("since", 1_700_000_000_000L)
            put("reason", "retry completed on an alternative route")
        })
    }.toString()

    /**
     * Loopback helm: `/api/rpc` answers empty, `/api/models` serves whatever
     * [suggest] last set and records each request URI, `/api/events` is a live
     * SSE stream fed from [emit]. Everything else 404s (the session tolerates it).
     * Handlers run on a real pool: the SSE handler blocks, and on the server's
     * default inline executor it would starve every other request.
     */
    private inner class Loopback {
        private val suggested = AtomicReference(gpt to false)
        val catalogRequests = Collections.synchronizedList(mutableListOf<String>())
        private val events = LinkedBlockingQueue<String>()
        @Volatile private var closed = false
        private val pool = Executors.newCachedThreadPool()

        fun suggest(model: ModelChoice, pinned: Boolean) = suggested.set(model to pinned)
        fun emit(payload: String) = events.put(payload)

        private fun respond(exchange: HttpExchange, body: String) {
            val bytes = body.encodeToByteArray()
            exchange.responseHeaders.add("content-type", "application/json")
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/api/rpc") { exchange ->
                exchange.requestBody.readBytes()
                respond(exchange, """{"result":{}}""")
            }
            createContext("/api/models") { exchange ->
                catalogRequests += exchange.requestURI.toString()
                val (model, pinned) = suggested.get()
                respond(exchange, """{"models":[${modelJson(model)}],"suggested":${modelJson(model)},""" +
                    """"hermesDefault":{"model":"${model.id}","env":"${gpt.id}","pinned":$pinned,"since":1,"reason":"retry"}}""")
            }
            createContext("/api/events") { exchange ->
                exchange.responseHeaders.add("content-type", "text/event-stream")
                exchange.sendResponseHeaders(200, 0)
                val out = exchange.responseBody
                try {
                    while (!closed) {
                        val payload = events.poll(100, TimeUnit.MILLISECONDS) ?: continue
                        out.write("data: $payload\n\n".encodeToByteArray())
                        out.flush()
                    }
                } catch (_: Exception) {
                } finally {
                    runCatching { out.close() }
                }
            }
            setExecutor(pool)
            start()
        }
        val http = HttpClient(OkHttp)
        val baseUrl = "http://127.0.0.1:${server.address.port}"
        fun close() { closed = true; http.close(); server.stop(0); pool.shutdownNow() }
    }

    /** Runs [block] against a started session whose device prefs are exactly [chosenByHand] / [stored]. */
    private suspend fun withSession(
        chosenByHand: Boolean,
        stored: ModelChoice?,
        block: suspend (HelmSession, Loopback) -> Unit,
    ) = coroutineScope {
        val loopback = Loopback()
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        val keys = listOf("threadId", "model", MODEL_CHOSEN_KEY)
        val saved = keys.associateWith { Storage.get(it) }
        Storage.put("threadId", "")
        Storage.put(MODEL_CHOSEN_KEY, if (chosenByHand) "yes" else "")
        Storage.put("model", stored?.let(::modelJson) ?: "")
        try {
            val session = HelmSession(HelmClient(loopback.http, loopback.baseUrl, "test"), scope)
            session.start()
            block(session, loopback)
        } finally {
            saved.forEach { (key, value) -> Storage.put(key, value.orEmpty()) }
            scope.cancel()
            loopback.close()
        }
    }

    private suspend fun waitUntil(what: String, session: HelmSession, loopback: Loopback, condition: () -> Boolean) {
        val met = withTimeoutOrNull(5_000) { while (!condition()) delay(10); true }
        assertEquals(true, met, "$what [conn=${session.conn} model=${session.model?.id} default=${session.hermesDefault} catalogue=${loopback.catalogRequests}]")
    }

    @Test fun defaultModelEventRefetchesRoutesAndAdoptsTheNewSuggestion() = runBlocking {
        withSession(chosenByHand = false, stored = null) { session, loopback ->
            waitUntil("a fresh device adopts the helm's suggestion at start", session, loopback) { session.model?.id == gpt.id }
            assertEquals(listOf("/api/models?scope=routes"), loopback.catalogRequests.toList())
            assertEquals(false, session.hermesDefault?.pinned)
            assertNull(Storage.get(MODEL_CHOSEN_KEY), "adoption is not a manual pick")

            loopback.suggest(opus, pinned = true)
            loopback.emit(defaultModelEvent(opus.id))
            waitUntil("the event re-reads the catalogue and follows the new default", session, loopback) { session.model?.id == opus.id }
            assertEquals(
                listOf("/api/models?scope=routes", "/api/models?scope=routes"),
                loopback.catalogRequests.toList(),
                "exactly one more `routes` fetch, nothing else",
            )
            assertEquals("Opus 5", session.model?.label, "the Hero header reads session.model — no restart needed")
            assertEquals(opus.id, session.hermesDefault?.model)
            assertEquals(true, session.hermesDefault?.pinned)
            assertNull(Storage.get(MODEL_CHOSEN_KEY), "following the helm is still not a manual pick")
            assertNull(session.chat.routeLabel, "no thread is open, so nothing else names the route")
        }
    }

    @Test fun defaultModelEventDoesNotOverrideAManualPick() = runBlocking {
        withSession(chosenByHand = true, stored = mine) { session, loopback ->
            waitUntil("start reads the catalogue", session, loopback) { session.hermesDefault != null }
            assertEquals(mine, session.model, "the operator's pick survives the start-up suggestion")

            loopback.suggest(opus, pinned = true)
            loopback.emit(defaultModelEvent(opus.id))
            waitUntil("the event still refreshes the catalogue", session, loopback) { session.hermesDefault?.pinned == true }
            assertEquals(2, loopback.catalogRequests.size)
            assertEquals(opus.id, session.hermesDefault?.model, "the pin is known, so Settings can offer a reset")
            assertEquals(mine, session.model, "an explicit manual pick on this device stands")
            assertEquals("yes", Storage.get(MODEL_CHOSEN_KEY))
        }
    }
}
