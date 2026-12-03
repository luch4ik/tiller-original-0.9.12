package online.luchik.helm.ui

import online.luchik.helm.state.ClaudeSession
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The drawer's live rows ("Sessions first", 2026-09-20) reduced to data: the
 * status word, its fallbacks for a helm that does not send the agent fields,
 * the age, the busy count and the six-row cap.
 */
class LiveRowsTest {
    private val nowMs = 1_700_000_000_000L
    private val nowS = nowMs / 1000

    private fun session(
        id: String = "claude-aaaa1111",
        title: String = "fable ~/tiller",
        cwd: String? = "/home/example/tiller",
        updatedAt: Long = nowS - 16 * 60,
        liveState: String? = null,
        wrapper: String? = "fable",
        live: Boolean = true,
        detached: Boolean = false,
        agentName: String? = null,
        agentStatus: String? = null,
        agentStatusAt: Long? = null,
        lastPrompt: String? = null,
        model: String? = null,
    ) = ClaudeSession(
        id = id, sessionId = id.removePrefix("claude-"), title = title, cwd = cwd, updatedAt = updatedAt,
        liveState = liveState, wrapper = wrapper, live = live, detached = detached,
        agentName = agentName, agentStatus = agentStatus, agentStatusAt = agentStatusAt,
        lastPrompt = lastPrompt, model = model,
    )

    // ------------------------------------------------------------ status

    @Test fun agentStatusWinsWhenTheHelmSendsIt() {
        assertEquals("busy", liveStatus("busy", live = true, detached = false))
        assertEquals("idle", liveStatus("idle", live = true, detached = false))
        assertEquals("busy", liveStatus(" Busy ", live = false, detached = true), "trimmed, case-folded")
        // A detached agent the helm knows is idle reads idle on row 1; row 2 says detached.
        assertEquals("idle", liveStatus("idle", live = false, detached = true))
    }

    @Test fun nullAgentStatusFallsBackToPresence() {
        assertEquals("idle", liveStatus(null, live = true, detached = false))
        assertEquals("detached", liveStatus(null, live = false, detached = true))
        assertEquals("busy", liveStatus(null, live = true, detached = false, liveState = "busy"), "legacy live.state")
        assertEquals("idle", liveStatus("running", live = true, detached = false), "unknown word → presence")
    }

    @Test fun rowFromASessionWithAllAgentFields() {
        val row = liveRowOf(
            session(
                agentName = "nvx-99", agentStatus = "busy", agentStatusAt = nowS - 20,
                lastPrompt = "a lot of stuff\nhappened   on tiller", model = "fable-5-1",
            ),
            nowMs,
        )
        assertEquals("nvx-99", row.name)
        assertEquals("fable", row.chip, "wrapper before model")
        assertEquals("busy", row.status)
        assertTrue(row.busy)
        assertFalse(row.detached)
        assertEquals("now", row.age, "agentStatusAt is later than updatedAt")
        assertEquals("a lot of stuff happened on tiller", row.prompt, "one line, whitespace collapsed")
        assertNull(row.trailer)
    }

    @Test fun rowFallsBackWhenAgentFieldsAreNull() {
        val row = liveRowOf(session(), nowMs)
        assertEquals("fable ~/tiller", row.name, "title stands in for agentName")
        assertEquals("idle", row.status)
        assertEquals("16m", row.age, "updatedAt alone")
        assertEquals("~/tiller", row.prompt, "cwd shortened stands in for lastPrompt")
        assertEquals("fable", row.chip)
        assertNull(row.trailer)
    }

    @Test fun detachedRowReadsDetachedOnceNotTwice() {
        // No agentStatus: row 1 says detached, so row 2 carries no trailer.
        val bare = liveRowOf(session(wrapper = null, live = false, detached = true), nowMs)
        assertEquals("detached", bare.status)
        assertTrue(bare.detached)
        assertFalse(bare.busy)
        assertNull(bare.trailer)
        assertNull(bare.chip, "no wrapper, no model → no chip")
        // agentStatus known: row 1 says idle, row 2 ends with the mono "detached".
        val known = liveRowOf(session(live = false, detached = true, agentStatus = "idle", lastPrompt = "/effort max"), nowMs)
        assertEquals("idle", known.status)
        assertEquals("detached", known.trailer)
        assertEquals("/effort max", known.prompt)
    }

    @Test fun modelIsTheChipWhenNoWrapperIsKnown() {
        assertEquals("opus-5", liveRowOf(session(wrapper = null, model = "opus-5"), nowMs).chip)
    }

    // --------------------------------------------------------------- age

    @Test fun ageIsTheLaterOfStatusAndUpdate() {
        assertEquals("16m", liveAge(null, nowS - 16 * 60, nowMs))
        assertEquals("3h", liveAge(nowS - 3 * 3600, nowS - 5 * 86_400, nowMs), "status newer than transcript")
        assertEquals("2d", liveAge(nowS - 5 * 86_400, nowS - 2 * 86_400, nowMs), "transcript newer than status")
        assertEquals("", liveAge(null, 0L, nowMs), "nothing known → no age")
    }

    @Test fun millisecondTimestampsAreReadAsMilliseconds() {
        assertEquals("16m", liveAge((nowS - 16 * 60) * 1000, 0L, nowMs))
        assertEquals(nowS, toUnixSeconds(nowMs))
        assertEquals(nowS, toUnixSeconds(nowS))
    }

    // ------------------------------------------------------------ prompt

    @Test fun promptLineCapsAndCollapses() {
        assertNull(promptLine(null))
        assertNull(promptLine("  \n\t "))
        assertEquals("one two", promptLine(" one \n\n two "))
        val long = "x".repeat(200)
        assertEquals(160, promptLine(long)!!.length)
        assertTrue(promptLine(long)!!.endsWith("…"))
        assertNull(liveSubtitle(null, null))
        assertNull(liveSubtitle("", "  "))
        assertEquals("~/tiller/mobile", liveSubtitle(null, "/home/example/tiller/mobile"))
    }

    // --------------------------------------------------- count, order, cap

    private fun rows(n: Int, busyAt: Set<Int> = emptySet(), detachedAt: Set<Int> = emptySet()) =
        (0 until n).map { i ->
            liveRowOf(
                session(
                    id = "claude-$i", title = "s$i",
                    agentStatus = if (i in busyAt) "busy" else "idle",
                    live = i !in detachedAt, detached = i in detachedAt,
                ),
                nowMs,
            )
        }

    @Test fun busyCountCountsBusyRowsOnly() {
        assertEquals(0, busyCount(rows(4)))
        assertEquals(2, busyCount(rows(4, busyAt = setOf(1, 3))))
        assertEquals(1, busyCount(rows(3, busyAt = setOf(2), detachedAt = setOf(2))), "a busy detached agent still counts")
    }

    @Test fun busyRowsComeFirstInHelmOrder() {
        val ordered = orderLiveRows(rows(5, busyAt = setOf(1, 4)))
        assertEquals(listOf("claude-1", "claude-4", "claude-0", "claude-2", "claude-3"), ordered.map { it.id })
    }

    @Test fun sixRowsShowBeforeTheToggle() {
        val six = rows(6)
        assertEquals(6, visibleLiveRows(six, expanded = false).size)
        assertFalse(liveRowsOverflow(six), "exactly six needs no toggle")
        val nine = rows(9, busyAt = setOf(8))
        assertTrue(liveRowsOverflow(nine))
        assertEquals(6, visibleLiveRows(nine, expanded = false).size)
        assertEquals(9, visibleLiveRows(nine, expanded = true).size)
        assertEquals(LIVE_ROWS_CAP, 6)
        // The busy agent at the end of the helm's list is not hidden behind the cap.
        assertEquals("claude-8", visibleLiveRows(orderLiveRows(nine), expanded = false).first().id)
    }

    @Test fun theRowNamesTheModelShortly() {
        assertEquals("opus 5.5", liveModelLabel("claude-opus-5-5"))
        assertEquals("sonnet 5", liveModelLabel("us.anthropic.claude-sonnet-5-v1:0"))
        assertEquals("opus 4.1", liveModelLabel("claude-opus-4-1-20250805"))
        assertEquals("opus 5", liveModelLabel("claude-opus-5-20260101"))
        assertEquals("gpt-5.6-luna", liveModelLabel("gpt-5.6-luna"))
        assertEquals("opus 5", liveRowOf(session(wrapper = "claude-bedrock", model = "claude-opus-5"), nowMs).model)
        assertEquals(null, liveRowOf(session(model = null), nowMs).model)
    }
}
