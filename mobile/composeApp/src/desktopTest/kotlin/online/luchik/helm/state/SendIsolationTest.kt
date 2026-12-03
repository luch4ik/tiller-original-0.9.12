package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import online.luchik.helm.net.HelmClient
import kotlin.test.*

class SendIsolationTest {
    @Test fun lateSendCallbacksCannotChangeAnotherConversation() = runBlocking {
        for (fail in listOf(false, true)) {
            val arrived = CountDownLatch(1)
            val release = CountDownLatch(1)
            val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
            server.createContext("/api/rpc") { exchange ->
                exchange.use {
                    val request = it.requestBody.readBytes().decodeToString()
                    val sending = request.contains("turn/start")
                    if (sending) { arrived.countDown(); release.await(5, TimeUnit.SECONDS) }
                    val body = (if (sending && fail) """{"error":"Synthetic rejection"}""" else """{"result":{}}""").toByteArray()
                    it.sendResponseHeaders(if (sending && fail) 502 else 200, body.size.toLong())
                    it.responseBody.write(body)
                }
            }
            server.start()
            val http = HttpClient(OkHttp)
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val session = HelmSession(HelmClient(http, "http://127.0.0.1:" + server.address.port, "test"), scope)
                session.chat.threadId = "hermes-synthetic"
                var callback = false
                session.send("synthetic", onAccepted = { callback = true }, onError = { callback = true })
                withTimeout(5000) { while (arrived.count > 0) delay(10) }
                session.newThread()
                release.countDown()
                withTimeout(5000) { while (session.attachmentSending) delay(10) }
                assertFalse(callback)
                assertNull(session.chat.notice)
            } finally { release.countDown(); scope.cancel(); http.close(); server.stop(0) }
        }
    }
}
