package online.luchik.helm.state

import kotlin.test.*

class RunStatusTest {
    @Test fun quietTurnsOfferRecoveryWhileLongToolsStayLive() {
        val status = runStatus(ConnState.Online, true, 45_000, progressAt = 0)!!
        assertEquals(RunPhase.Quiet, status.phase)
        assertEquals(listOf(RunAction.Stop, RunAction.Retry), status.actions)
        assertEquals(RunPhase.Tool, runStatus(ConnState.Online, true, 45_000,
            progressAt = 0, activeItemType = "commandExecution")!!.phase)
        assertEquals(RunPhase.Quiet, runStatus(ConnState.Online, true, 45_000,
            progressAt = 0, activeItemType = "commandExecution", stalledForMs = 45_000)!!.phase)
    }

    @Test fun stopHasADeadlineAndAnEscape() {
        assertEquals(RunPhase.Stopping, runStatus(ConnState.Online, true, 9_999, stopRequestedAt = 0)!!.phase)
        val status = runStatus(ConnState.Online, true, 10_000, stopRequestedAt = 0)!!
        assertEquals(RunPhase.StopUnconfirmed, status.phase)
        assertEquals(listOf(RunAction.MarkStopped), status.actions)
    }

    @Test fun connectionAndHumanWaitsOutrankSilence() {
        assertEquals(RunPhase.AuthRequired, runStatus(ConnState.AuthRequired, true, 99_000, progressAt = 0)!!.phase)
        assertEquals(RunPhase.Offline, runStatus(ConnState.Reconnecting, true, 99_000, progressAt = 0)!!.phase)
        assertEquals(RunPhase.Approval, runStatus(ConnState.Online, true, 99_000, progressAt = 0, approvalPending = true)!!.phase)
        assertEquals(RunPhase.Clarify, runStatus(ConnState.Online, true, 99_000, progressAt = 0, clarifyPending = true)!!.phase)
        assertNull(runStatus(ConnState.Online, false, 99_000))
    }
}
