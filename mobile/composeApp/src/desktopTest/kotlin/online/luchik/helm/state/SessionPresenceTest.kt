package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Presence, not history. The server sends `live` only for HEADED terminals, so
 * a running-but-unheaded agent arrives as live=false/detached=true. Treating
 * that as idle is what hid already-running sessions behind the search box.
 */
class SessionPresenceTest {
    private fun session(live: Boolean, detached: Boolean) = ClaudeSession(
        id = "claude-abc",
        sessionId = "abc",
        title = "t",
        cwd = null,
        updatedAt = 0L,
        liveState = null,
        wrapper = null,
        live = live,
        detached = detached,
    )

    @Test
    fun headedAndDetachedAgentsBothCountAsRunning() {
        assertTrue(session(live = true, detached = false).running, "headed terminal")
        assertTrue(session(live = false, detached = true).running, "running, no visible terminal")
    }

    @Test
    fun onlyASessionThatIsNeitherIsHistory() {
        assertFalse(session(live = false, detached = false).running)
    }

    @Test
    fun detachedDefaultsOffSoAnOldServerStillParses() {
        // A helm predating the `detached` field omits it entirely; presence must
        // degrade to headed-only rather than throwing or inventing liveness.
        val legacy = ClaudeSession(
            id = "claude-old",
            sessionId = "old",
            title = "t",
            cwd = null,
            updatedAt = 0L,
            liveState = null,
            wrapper = null,
            live = false,
        )
        assertFalse(legacy.detached)
        assertFalse(legacy.running)
    }
}
