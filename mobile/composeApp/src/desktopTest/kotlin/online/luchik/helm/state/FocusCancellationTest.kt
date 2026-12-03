package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import kotlinx.coroutines.*
import online.luchik.helm.net.HelmClient
import kotlin.test.*

class FocusCancellationTest {
    @Test fun cancelledNavigationDoesNotCreateAgentFailure() = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val entered = CompletableDeferred<Unit>()
        server.createContext("/api/rpc") { exchange -> entered.complete(Unit); exchange.close() }
        server.start()
        val http = HttpClient(OkHttp)
        val session = HelmSession(HelmClient(http, "http://127.0.0.1:${server.address.port}", "test-only"), this)
        try {
            val loading = launch { session.openThread("hermes-focus-test") }
            withTimeout(5000) { entered.await() }
            loading.cancel(CancellationException("Child of the scoped flow was cancelled"))
            loading.join()
            assertTrue(loading.isCancelled)
            assertNull(session.chat.notice)
            assertFalse(session.chat.hydrating)
        } finally { session.close(); http.close(); server.stop(0) }
    }
}
