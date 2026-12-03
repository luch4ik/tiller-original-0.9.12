package online.luchik.helm.state

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmEvent
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * 2026-10-23: 109 s of context compression, then six photo analyses — no event for ten minutes
 * while the gateway reported the run running — and the helm stopped it at exactly 600 s ("The model
 * stopped responding"). The helm now says the run is alive; the line says "still working".
 */
class StillWorkingTest {
    @Test fun aSilenceTheGatewayStillReportsReadsAsStillWorkingWithStopAsTheWayOut() {
        val status = runStatus(ConnState.Online, true, 200_000, progressAt = 10_000, stalledForMs = 190_000, stalledAlive = true)!!
        assertEquals(RunPhase.Quiet, status.phase)
        assertEquals("Still working · no updates for 3m 10s", status.label)
        assertEquals(listOf(RunAction.Stop), status.actions, "a retry would start the same slow work over")
        // Without the gateway's word it is the old warning, unchanged.
        val stuck = runStatus(ConnState.Online, true, 200_000, progressAt = 10_000, stalledForMs = 190_000)!!
        assertEquals("No updates for 3m 10s — the model may be stuck", stuck.label)
        assertEquals(listOf(RunAction.Stop, RunAction.Retry), stuck.actions)
        // A person waited on still outranks it.
        assertEquals(RunPhase.Approval, runStatus(ConnState.Online, true, 200_000, stalledForMs = 190_000, stalledAlive = true, approvalPending = true)!!.phase)
    }

    @Test fun theStallReportCarriesTheGatewaysWordOnTheRun() {
        val chat = ChatStore()
        chat.resetTo("hermes-still", null)
        chat.apply(HelmEvent(seq = 1, method = "turn/started", params = buildJsonObject {
            put("threadId", "hermes-still"); put("turn", buildJsonObject { put("id", "hermes-turn-1") })
        }))
        chat.apply(HelmEvent(seq = 2, method = "tiller/turnStalled", params = buildJsonObject {
            put("threadId", "hermes-still"); put("turnId", "hermes-turn-1"); put("silentForMs", 180_000); put("alive", true)
        }))
        assertEquals(true, chat.stall?.alive)
        assertEquals(180_000L, chat.stall?.silentForMs)
        chat.apply(HelmEvent(seq = 3, method = "tiller/turnStalled", params = buildJsonObject {
            put("threadId", "hermes-still"); put("turnId", "hermes-turn-1"); put("silentForMs", 240_000); put("alive", false)
        }))
        assertEquals(false, chat.stall?.alive, "the gateway stopped answering for the run")
        // An older helm says nothing about the run: no claim either way.
        chat.apply(HelmEvent(seq = 4, method = "tiller/turnStalled", params = buildJsonObject {
            put("threadId", "hermes-still"); put("turnId", "hermes-turn-1"); put("silentForMs", 300_000)
        }))
        assertEquals(false, chat.stall?.alive)
    }
}
