package online.luchik.helm.ui

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import online.luchik.helm.net.parseClaudeSessions
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A live Claude session the registry reports `waiting` (blocked on the owner — the helm passes
 * `waitingFor`, and keeps `agentStatus` null for it) read as an idle grey row; the web drawer
 * says "waiting · <what>" (2026-10-24 audit).
 */
class LiveWaitingTest {
    private val body = Json.parseToJsonElement(
        """{"sessions":[
          {"id":"claude-a","sessionId":"a","title":"t","updatedAt":1,"live":{"state":"waiting","wrapper":"fable"},"detached":false,"agentStatus":null,"waitingFor":"permission"},
          {"id":"claude-b","sessionId":"b","title":"t","updatedAt":1,"live":null,"detached":true,"waitingFor":"question"},
          {"id":"claude-c","sessionId":"c","title":"t","updatedAt":1,"live":{"state":"waiting"},"detached":false},
          {"id":"claude-d","sessionId":"d","title":"t","updatedAt":1,"live":{"state":"idle"},"detached":false,"agentStatus":"idle"},
          {"id":"claude-e","sessionId":"e","title":"t","updatedAt":1,"live":{"state":"busy"},"detached":false,"agentStatus":"busy"}
        ]}""",
    ).jsonObject

    @Test fun aSessionBlockedOnTheOwnerSaysSoAndOnWhat() {
        val rows = parseClaudeSessions(body, "test").associateBy { it.id }
        assertEquals("permission", rows.getValue("claude-a").waitingFor)
        assertNull(rows.getValue("claude-d").waitingFor)

        val headed = liveRowOf(rows.getValue("claude-a"), 0)
        assertEquals("waiting · permission", headed.status)
        assertTrue(headed.waiting)
        assertFalse(headed.busy, "waiting is not work: no pulsing dot")
        assertNull(headed.trailer)

        val detached = liveRowOf(rows.getValue("claude-b"), 0)
        assertEquals("waiting · question", detached.status)
        assertTrue(detached.waiting)
        assertEquals("detached", detached.trailer, "row 2 still says nothing heads it")

        val bare = liveRowOf(rows.getValue("claude-c"), 0)
        assertEquals("waiting", bare.status, "an older helm without waitingFor: the registry word alone")
        assertTrue(bare.waiting)

        assertEquals("idle", liveRowOf(rows.getValue("claude-d"), 0).status)
        assertFalse(liveRowOf(rows.getValue("claude-d"), 0).waiting)
        assertEquals("busy", liveRowOf(rows.getValue("claude-e"), 0).status)
    }

    @Test fun theHelmsBusyIdleWordStillWins() {
        assertEquals("busy", liveStatus("busy", live = true, detached = false, liveState = "waiting", waitingFor = "permission"))
        assertEquals("waiting · plan approval", liveStatus(null, live = true, detached = false, liveState = "waiting", waitingFor = " plan approval "))
        assertEquals("detached", liveStatus(null, live = false, detached = true))
    }
}
