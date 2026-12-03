package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.Collections
import java.util.concurrent.Executors
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import online.luchik.helm.net.HelmClient

/**
 * A loopback helm for session tests: every request goes through `handler`
 * (path, rpc method, rpc params) → (status, body); `/api/rpc` calls are
 * recorded in order so a test can assert which verbs ran and with what.
 */
internal class LoopbackHelm(
    private val handler: (path: String, method: String?, params: JsonObject?) -> Pair<Int, String>,
) : AutoCloseable {
    class Call(val method: String, val params: JsonObject)

    val rpcCalls: MutableList<Call> = Collections.synchronizedList(mutableListOf())
    private val executor = Executors.newCachedThreadPool()
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { exchange ->
            val body = exchange.requestBody.bufferedReader().use { it.readText() }
            val path = exchange.requestURI.path
            var method: String? = null
            var params: JsonObject? = null
            if (path == "/api/rpc" && body.isNotBlank()) {
                val request = runCatching { Json.parseToJsonElement(body).jsonObject }.getOrNull()
                method = request?.get("method")?.jsonPrimitive?.content
                params = request?.get("params") as? JsonObject
                if (method != null) rpcCalls += Call(method, params ?: JsonObject(emptyMap()))
            } else if (body.isNotBlank()) {
                params = runCatching { Json.parseToJsonElement(body).jsonObject }.getOrNull()
            }
            val (status, response) = handler(path, method, params)
            val bytes = response.encodeToByteArray()
            exchange.responseHeaders.add("content-type", "application/json")
            exchange.sendResponseHeaders(status, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        this.executor = executor
        start()
    }
    val http = HttpClient(OkHttp)
    val baseUrl = "http://127.0.0.1:${server.address.port}"
    val client = HelmClient(http, baseUrl, "test")

    fun methods(): List<String> = synchronized(rpcCalls) { rpcCalls.map { it.method } }
    fun calls(method: String): List<Call> = synchronized(rpcCalls) { rpcCalls.filter { it.method == method } }

    override fun close() {
        http.close()
        server.stop(0)
        executor.shutdownNow()
    }
}

/** Run with laptop sessions forced on/off, restoring the device preference afterwards. */
internal inline fun <T> withLaptopSessions(show: Boolean, block: () -> T): T {
    val previous = AppPreferences.showLaptopSessions
    AppPreferences.updateLaptopSessions(show)
    try {
        return block()
    } finally {
        AppPreferences.updateLaptopSessions(previous)
    }
}
