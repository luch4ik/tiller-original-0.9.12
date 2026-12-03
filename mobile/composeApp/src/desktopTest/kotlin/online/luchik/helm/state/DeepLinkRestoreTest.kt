package online.luchik.helm.state

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import online.luchik.helm.Storage
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

/**
 * A notification tap on a cold start. MainActivity records the tapped thread before composition;
 * TillerApp's `LaunchedEffect(current) { current.start() }` queues the restore of the last-viewed
 * thread; Helm's deep-link collector — queued before that restore — opens the tapped thread. The
 * restore used to run last and replace it, so the tap opened the previously viewed thread.
 */
class DeepLinkRestoreTest {
    private val previous = "hermes-previous"
    private val tapped = "hermes-tapped"

    /** `thread/resume` answers for any thread; the previous one slowly, like a real five-figure transcript. */
    private fun helm(slowPrevious: Boolean) = LoopbackHelm { path, method, params ->
        if (path == "/api/rpc" && method == "thread/resume") {
            val id = params?.str("threadId")
            if (slowPrevious && id == previous) Thread.sleep(300)
            200 to """{"result":{"thread":{"id":"$id","turns":[]}}}"""
        } else 404 to """{"error":"not served by this test helm"}"""
    }

    private fun resumed(helm: LoopbackHelm) = helm.calls("thread/resume").map { it.params.str("threadId") }

    private fun withSession(slowPrevious: Boolean = true, block: suspend CoroutineScope.(HelmSession, LoopbackHelm) -> Unit) = runBlocking {
        val savedThread = Storage.get("threadId")
        Storage.put("threadId", previous)
        val helm = helm(slowPrevious)
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            block(HelmSession(helm.client, scope), helm)
        } finally {
            scope.cancel()
            helm.close()
            DeepLink.pendingThread.value = null
            Storage.put("threadId", savedThread.orEmpty())
        }
    }

    @Test fun aTapCollectedRightAfterStartKeepsTheTappedThread() = withSession { session, helm ->
        // The collector's coroutine was queued at composition, before start() queued the restore.
        val tap = launch { session.openThread(tapped) }
        session.start()
        tap.join()
        delay(700) // long enough for the slow restore to have landed, had it run
        assertEquals(tapped, session.chat.threadId)
        assertEquals(tapped, Storage.get("threadId"), "the next launch restores the tapped thread too")
        assertEquals(listOf(tapped), resumed(helm), "the previous thread is never even loaded")
        assertFalse(session.restoringThread)
    }

    @Test fun aTapPendingAtStartSkipsTheRestore() = withSession { session, helm ->
        DeepLink.pendingThread.value = tapped
        session.start()
        assertFalse(session.restoringThread, "nothing is being restored")
        // App.kt's collector, once Helm composes.
        val id = DeepLink.pendingThread.value!!
        DeepLink.pendingThread.value = null
        session.openThread(id)
        delay(500)
        assertEquals(tapped, session.chat.threadId)
        assertEquals(listOf(tapped), resumed(helm))
    }

    @Test fun aTapDuringASlowRestoreWins() = withSession { session, helm ->
        session.start()
        delay(100) // the restore is now waiting on its slow resume
        session.openThread(tapped)
        delay(600)
        assertEquals(tapped, session.chat.threadId)
        assertEquals(tapped, Storage.get("threadId"))
        assertNull(session.chat.notice, "a cancelled restore is navigation, not a failure")
        assertEquals(previous, resumed(helm).first())
    }

    @Test fun withoutATapTheLastViewedThreadIsStillRestored() = withSession(slowPrevious = false) { session, _ ->
        session.start()
        val restored = withTimeoutOrNull(5_000) { while (session.restoringThread || session.chat.threadId != previous) delay(10); true }
        assertEquals(true, restored, "restore finished on ${session.chat.threadId}")
        assertEquals(previous, Storage.get("threadId"))
    }
}
