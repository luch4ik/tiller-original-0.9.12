package online.luchik.helm.state

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonPrimitive
import online.luchik.helm.net.HelmError
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * "Interrupt & steer" on a terminal-owned Claude session is one `turn/terminal-steer` round
 * trip on a 2026-09-20+ helm; an older helm answers unknown-method and the phone runs the old
 * interrupt → settle → send sequence itself. Either way the bubble is the slim SteeredBubble.
 */
class TerminalSteerTest {
    private fun session(helm: LoopbackHelm, scope: CoroutineScope): HelmSession {
        val session = HelmSession(helm.client, scope)
        session.chat.resetTo("claude-a", "/tmp")
        session.chat.readOnly = true
        session.chat.terminal = TerminalInfo(available = true, kind = "tmux", label = "pane 1")
        session.terminalSteerSettleMs = 20
        return session
    }

    private suspend fun ItemState.awaitSteer(state: String) = withTimeout(5_000) { while (steerDelivery != state) delay(10) }

    @Test fun aNewHelmSteersInOneRoundTrip() = runBlocking<Unit> {
        LoopbackHelm { _, method, _ ->
            if (method == "turn/terminal-steer") 200 to """{"result":{"terminal":{"ok":true},"steered":true}}""" else 200 to """{"result":{}}"""
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val s = session(helm, scope)
                var sent = false
                s.interruptAndSteer("stop — use the staging box") { sent = true }
                val row = s.chat.items.single()
                assertTrue(row.steered, "renders as the mid-turn correction bubble")
                assertEquals("sending", row.steerDelivery)
                assertEquals(DeliveryStage.Done, s.chat.deliveryStage(row), "steers carry their own label")
                row.awaitSteer("accepted")
                withTimeout(5_000) { while (!sent) delay(10) }
                assertEquals(listOf("turn/terminal-steer"), helm.methods())
                val call = helm.calls("turn/terminal-steer").single().params
                assertEquals("claude-a", call["threadId"]?.jsonPrimitive?.content)
                assertEquals("stop — use the staging box", call["text"]?.jsonPrimitive?.content)
                assertEquals(row.raw!!.str("clientId"), call["clientId"]?.jsonPrimitive?.content)
                assertEquals(1, s.chat.items.size)
            } finally {
                scope.cancel()
            }
        }
    }

    @Test fun anOlderHelmFallsBackToInterruptSettleSend() = runBlocking<Unit> {
        LoopbackHelm { _, method, _ ->
            if (method == "turn/terminal-steer") 500 to """{"error":"The claude engine does not support turn/terminal-steer."}"""
            else 200 to """{"result":{"terminal":{"ok":true}}}"""
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val s = session(helm, scope)
                s.interruptAndSteer("actually, skip the tests")
                val row = s.chat.items.single()
                row.awaitSteer("accepted")
                assertEquals(listOf("turn/terminal-steer", "turn/terminal-interrupt", "turn/terminal-send"), helm.methods())
                val send = helm.calls("turn/terminal-send").single().params
                assertEquals(row.raw!!.str("clientId"), send["clientId"]?.jsonPrimitive?.content, "the fallback still names the clientId for the echo")
                assertEquals(null, s.chat.notice, "a handled fallback is not an error")
            } finally {
                scope.cancel()
            }
        }
    }

    @Test fun aGenuineRefusalDoesNotRunTheFallbackAndMarksTheBubbleFailed() = runBlocking<Unit> {
        LoopbackHelm { _, method, _ ->
            if (method == "turn/terminal-steer") 500 to """{"error":"The terminal did not accept input in time."}"""
            else 200 to """{"result":{}}"""
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val s = session(helm, scope)
                s.interruptAndSteer("hold on")
                val row = s.chat.items.single()
                row.awaitSteer("failed")
                assertEquals(listOf("turn/terminal-steer"), helm.methods(), "no interrupt is fired on a real refusal")
                assertEquals(NoticeKind.NotSteerable, s.chat.notice?.kind)
                assertTrue(s.chat.notice?.message?.contains("did not accept input") == true)
                assertEquals(1, s.chat.items.size, "the correction stays on screen to copy and resend")
            } finally {
                scope.cancel()
            }
        }
    }

    @Test fun unknownMethodClassifier() {
        assertTrue(isUnknownMethodFailure(HelmError("The claude engine does not support turn/terminal-steer.")))
        assertTrue(isUnknownMethodFailure(HelmError("This is the original live terminal. Use Send now or interrupt; queued takeover is not supported.")))
        assertTrue(isUnknownMethodFailure(HelmError("Method not found")))
        assertTrue(isUnknownMethodFailure(HelmError("unknown method: turn/terminal-steer")))
        assertTrue(isUnknownMethodFailure(HelmError("POST /api/rpc → 404")))
        assertFalse(isUnknownMethodFailure(HelmError("The terminal did not accept input in time.")))
        assertFalse(isUnknownMethodFailure(HelmError("Claude handoff is in progress.")))
        assertFalse(isUnknownMethodFailure(HelmError("POST /api/rpc → 503")))
        assertFalse(isUnknownMethodFailure(java.io.IOException("Connection reset")), "transport failures never trigger the fallback")
    }
}
