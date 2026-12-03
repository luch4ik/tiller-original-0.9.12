package online.luchik.helm.state

import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The drawer only ever showed the newest 40 Hermes chats (the gateway held 314), and two cron jobs
 * took 12–14 of those rows: a week later real chats were out of reach.
 */
class HermesDrawerPagingTest {
    private fun row(id: String, updatedAt: Long = 0, scheduled: Boolean = false) =
        ThreadSummary(id = id, title = id, updatedAt = updatedAt, cwd = null, scheduled = scheduled)

    private fun json(rows: List<ThreadSummary>) = rows.joinToString(",", "[", "]") { row ->
        val flag = if (row.scheduled) ",\"scheduled\":true" else ""
        "{\"id\":\"${row.id}\",\"name\":\"${row.title}\",\"updatedAt\":${row.updatedAt}$flag}"
    }

    @Test fun olderPagesFollowTheFirstPageOnceEachAndSurviveARefresh() {
        val first = listOf(row("hermes-a", 10), row("claude-x", 9), row("hermes-b", 8))
        val older = listOf(row("hermes-b", 8), row("hermes-c", 5), row("hermes-d", 4))
        assertEquals(listOf("hermes-a", "claude-x", "hermes-b", "hermes-c", "hermes-d"), mergeThreadPages(first, older).map { it.id })
        assertTrue(mergeThreadPages(first, emptyList()) === first)
        // A new chat arrives: hermes-b drops off the first page into a gap no cursor reads again; it stays.
        val fresh = listOf(row("hermes-new", 11), row("hermes-a", 10), row("claude-x", 9))
        val kept = olderAfterRefresh(first, older, fresh)
        assertEquals(listOf("hermes-b", "hermes-c", "hermes-d"), kept.map { it.id })
    }

    @Test fun scheduledRunsAreKnownByTheHelmsFlagOrTheirSessionId() {
        assertTrue(row("hermes-cron_3f41c4bcd344_20261024_113150").isScheduledRun())
        assertTrue(row("hermes-anything", scheduled = true).isScheduledRun())
        assertFalse(row("hermes-tiller-mvmd5wj9-c3nvin").isScheduledRun())
        assertFalse(row("claude-cron_lookalike").isScheduledRun())
    }

    @Test fun theDrawerLoadsOlderConversationsAndKeepsThemAcrossARefresh() = runBlocking {
        val firstPage = AtomicReference(listOf(row("hermes-a", 10), row("hermes-b", 9)))
        val cursors = java.util.Collections.synchronizedList(mutableListOf<String?>())
        LoopbackHelm { _, method, params ->
            when {
                method == "thread/list" && params?.str("engine") == "hermes" -> {
                    cursors += params?.str("cursor")
                    200 to """{"result":{"data":${json(listOf(row("hermes-c", 5), row("hermes-cron_job_1", 4, scheduled = true)))},"nextCursor":null}}"""
                }
                method == "thread/list" -> 200 to """{"result":{"data":${json(firstPage.get())},"hermesCursor":"40"}}"""
                else -> 200 to """{"result":{}}"""
            }
        }.use { helm ->
            withLaptopSessions(false) {
                val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
                try {
                    val session = HelmSession(helm.client, scope)
                    session.refreshThreads()
                    assertEquals("40", session.hermesCursor)
                    assertEquals(listOf("hermes-a", "hermes-b"), session.threads.map { it.id })
                    session.loadOlderThreads()
                    assertNull(session.olderThreadsError)
                    assertEquals(listOf<String?>("40"), cursors.toList(), "older pages are asked for with the listing's cursor")
                    assertEquals(listOf("hermes-a", "hermes-b", "hermes-c", "hermes-cron_job_1"), session.threads.map { it.id })
                    assertTrue(session.threads.last().isScheduledRun())
                    assertNull(session.hermesCursor, "nothing older is left")
                    // A new chat pushes hermes-b off the first page: it stays, as do the paged rows.
                    firstPage.set(listOf(row("hermes-new", 11), row("hermes-a", 10)))
                    session.refreshThreads()
                    assertEquals(listOf("hermes-new", "hermes-a", "hermes-b", "hermes-c", "hermes-cron_job_1"), session.threads.map { it.id })
                    // An archived paged row leaves at once.
                    session.archive("hermes-c")
                    repeat(200) { if (session.threads.any { it.id == "hermes-c" }) kotlinx.coroutines.delay(10) }
                    assertFalse(session.threads.any { it.id == "hermes-c" })
                } finally {
                    scope.cancel()
                }
            }
        }
    }
}
