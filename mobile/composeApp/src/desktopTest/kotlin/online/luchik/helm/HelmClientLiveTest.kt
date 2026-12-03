package online.luchik.helm

import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.StreamStatus
import kotlin.test.Test
import kotlin.test.assertTrue
import org.junit.Assume.assumeTrue

/**
 * Live smoke against a running helm — set TILLER_URL/TILLER_TOKEN to enable.
 * Proves the auth header, the RPC envelope, the sessions endpoint and the SSE
 * parser against the real server rather than fixtures.
 */
class HelmClientLiveTest {
    private val url = System.getenv("TILLER_URL")
    private val token = System.getenv("TILLER_TOKEN")

    private suspend fun client(): HelmClient? {
        assumeTrue("Live helm credentials were not supplied", !url.isNullOrBlank() && !token.isNullOrBlank())
        if (url.isNullOrBlank() || token.isNullOrBlank()) return null
        val http = HttpClient(OkHttp)
        // Enrollment is one-time. Reuse its issued session across tests instead
        // of spending the same onboarding credential a second time.
        val session = issuedSession ?: HelmClient(http, url, token).exchangeEnrollment().also { issuedSession = it }
        return HelmClient(http, url, session)
    }

    companion object { private var issuedSession: String? = null }

    @Test
    fun authAndLists() = runBlocking {
        val helm = client() ?: return@runBlocking
        assertTrue(helm.checkAuth(), "token accepted")
        val threads = helm.listThreads()
        assertTrue(threads.isNotEmpty(), "thread/list returns rows")
        val sessions = helm.listClaudeSessions()
        assertTrue(sessions.isNotEmpty(), "claude sessions listed")
        println("live: ${threads.size} threads, ${sessions.size} claude sessions")
    }

    @Test
    fun sseConnects() = runBlocking {
        val helm = client() ?: return@runBlocking
        var up = false
        val job = launch {
            helm.events { status -> if (status is StreamStatus.Up) up = true }
                .collect { /* a quiet helm sends nothing — connecting is the test */ }
        }
        repeat(40) {
            if (up) return@repeat
            delay(250)
        }
        job.cancel()
        assertTrue(up, "SSE stream connected")
        println("live: SSE connected")
    }
}
