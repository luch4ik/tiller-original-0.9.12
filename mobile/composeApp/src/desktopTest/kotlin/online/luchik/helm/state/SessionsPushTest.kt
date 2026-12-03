package online.luchik.helm.state

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import online.luchik.helm.net.HelmError
import online.luchik.helm.net.HelmEvent
import online.luchik.helm.net.json
import online.luchik.helm.net.parseClaudeSessions
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * `tiller/sessions` (2026-09-20 helm): the exact `GET /api/claude/sessions` envelope, pushed on
 * registry/tmux changes. The phone swaps the list in without a round trip, retires any stale
 * fetch error, and says where the list came from so the drawer can stop polling while pushes flow.
 */
class SessionsPushTest {
    private val rowA = """{"id":"claude-aaaa","sessionId":"aaaa","title":"fable ~/tiller","cwd":"/home/x/tiller","updatedAt":1700000000,"live":{"kind":"interactive","state":"idle","wrapper":"fable"},"detached":false}"""
    private val rowB = """{"id":"claude-bbbb","sessionId":"bbbb","title":"codex lane","updatedAt":1700000001,"detached":true,"wrapper":"klaude","agentName":"lane-b","agentStatus":"busy","agentStatusAt":1700000002000,"lastPrompt":"fix the build","model":"claude-fable-5-1","startedAt":1699999999000}"""

    private fun push(vararg rows: String) = HelmEvent(
        seq = 9,
        method = "tiller/sessions",
        params = json.parseToJsonElement("""{"desktop":null,"headedAgents":[],"sessions":[${rows.joinToString(",")}]}""").jsonObject,
    )

    @Test fun pushReplacesTheListClearsTheErrorAndMarksTheSource() = runBlocking<Unit> {
        var fail = true
        LoopbackHelm { path, method, _ ->
            when {
                path == "/api/claude/sessions" && fail -> 503 to """{"error":"tmux inventory stalled"}"""
                path == "/api/claude/sessions" -> 200 to """{"sessions":[$rowA]}"""
                method == "thread/list" -> 200 to """{"result":{"data":[]}}"""
                else -> 200 to """{"result":{}}"""
            }
        }.use { helm ->
            withLaptopSessions(true) {
                val scope = CoroutineScope(coroutineContext + SupervisorJob())
                try {
                    val session = HelmSession(helm.client, scope)
                    session.refreshThreads()
                    assertNotNull(session.sessionsError, "the failing poll is said out loud first")
                    assertNull(session.sessionsSource)
                    assertFalse(session.sessionsLive)

                    session.apply(push(rowA, rowB))
                    assertEquals(listOf("claude-aaaa", "claude-bbbb"), session.sessions.map { it.id })
                    assertNull(session.sessionsError, "a push retires the stale fetch error")
                    assertEquals(SessionsSource.Push, session.sessionsSource)
                    assertTrue(session.sessionsUpdatedAt > 0)
                    assertTrue(session.sessionsLive, "a fresh push means the drawer can skip its poll")

                    // The pushed rows go through the same parser as the poll, optional agent fields included.
                    val headed = session.sessions[0]
                    assertTrue(headed.live && headed.running); assertEquals("fable", headed.wrapper)
                    assertNull(headed.agentName); assertNull(headed.agentStatus); assertNull(headed.lastPrompt); assertNull(headed.model)
                    val detached = session.sessions[1]
                    assertTrue(detached.detached && !detached.live && detached.running)
                    assertEquals("klaude", detached.wrapper, "top-level wrapper for detached rows")
                    assertEquals("lane-b", detached.agentName)
                    assertEquals("busy", detached.agentStatus)
                    assertEquals(1700000002000L, detached.agentStatusAt)
                    assertEquals("fix the build", detached.lastPrompt)
                    assertEquals("claude-fable-5-1", detached.model)
                    assertEquals(1699999999000L, detached.startedAt)

                    // The poll stays a working fallback and relabels the source.
                    fail = false
                    session.refreshThreads()
                    assertEquals(listOf("claude-aaaa"), session.sessions.map { it.id })
                    assertEquals(SessionsSource.Poll, session.sessionsSource)
                    assertFalse(session.sessionsLive)
                    assertNull(session.sessionsError)
                } finally {
                    scope.cancel()
                }
            }
        }
    }

    @Test fun aPushWithoutSessionsOrWhileLaptopSessionsAreOffIsIgnored() = runBlocking<Unit> {
        LoopbackHelm { _, _, _ -> 200 to """{"result":{}}""" }.use { helm ->
            withLaptopSessions(true) {
                val scope = CoroutineScope(coroutineContext + SupervisorJob())
                try {
                    val session = HelmSession(helm.client, scope)
                    session.apply(push(rowA))
                    assertEquals(listOf("claude-aaaa"), session.sessions.map { it.id })
                    // Contract mismatch: keep the last good list, no error, no source change.
                    session.apply(HelmEvent(10, "tiller/sessions", json.parseToJsonElement("""{"headedAgents":[]}""").jsonObject))
                    assertEquals(listOf("claude-aaaa"), session.sessions.map { it.id })
                    assertNull(session.sessionsError)
                    assertEquals(SessionsSource.Push, session.sessionsSource)

                    AppPreferences.updateLaptopSessions(false)
                    session.setLaptopSessionsEnabled(false)
                    assertTrue(session.sessions.isEmpty())
                    session.apply(push(rowA, rowB))
                    assertTrue(session.sessions.isEmpty(), "presence off: a push must not resurrect the group")
                    assertNull(session.sessionsSource)
                } finally {
                    scope.cancel()
                }
            }
        }
    }

    @Test fun aPollThatFinishesAfterAPushKeepsThePushedList() = runBlocking<Unit> {
        val arrived = CountDownLatch(1)
        val release = CountDownLatch(1)
        LoopbackHelm { path, method, _ ->
            when {
                path == "/api/claude/sessions" -> {
                    arrived.countDown()
                    release.await(5, TimeUnit.SECONDS)
                    200 to """{"sessions":[$rowA]}"""
                }
                method == "thread/list" -> 200 to """{"result":{"data":[]}}"""
                else -> 200 to """{"result":{}}"""
            }
        }.use { helm ->
            withLaptopSessions(true) {
                val scope = CoroutineScope(coroutineContext + SupervisorJob())
                try {
                    val session = HelmSession(helm.client, scope)
                    val poll = launch { session.refreshThreads() }
                    withTimeout(5_000) { while (arrived.count > 0) delay(10) }
                    session.apply(push(rowA, rowB))
                    release.countDown()
                    poll.join()
                    assertEquals(listOf("claude-aaaa", "claude-bbbb"), session.sessions.map { it.id }, "the older poll must not overwrite the newer push")
                    assertEquals(SessionsSource.Push, session.sessionsSource)
                    assertNull(session.sessionsError)
                } finally {
                    release.countDown()
                    scope.cancel()
                }
            }
        }
    }

    @Test fun theSharedParserToleratesMissingOrOddOptionalFields() {
        val body = json.parseToJsonElement(
            """{"sessions":[{"id":"claude-x","agentStatus":"weird","agentName":"","lastPrompt":"   ","startedAt":"not-a-number"},"junk",{"noid":1}]}""",
        ).jsonObject
        val rows = parseClaudeSessions(body, "test")
        val row = rows.single()
        assertEquals("claude-x", row.id)
        assertNull(row.agentStatus, "only busy|idle are meaningful")
        assertNull(row.agentName); assertNull(row.lastPrompt); assertNull(row.startedAt); assertNull(row.agentStatusAt); assertNull(row.model)
        assertFalse(row.running)
        val err = assertFailsWith<HelmError> { parseClaudeSessions(json.parseToJsonElement("""{"headedAgents":[]}""").jsonObject, "tiller/sessions") }
        assertTrue(err.message!!.contains("tiller/sessions") && err.message!!.contains("sessions[]"), err.message!!)
    }
}
