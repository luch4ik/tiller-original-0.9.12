package online.luchik.helm.notify

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AwayAlertsTest {
    private fun notify(params: String) = """{"seq":41,"method":"tiller/notify","params":$params}"""

    @Test fun aNotifyFrameParsesIntoAnAlertAndForeignFramesAreIgnored() {
        val frame = parseAwayFrame(notify("""{"title":"Turn finished · Fix login","body":"Laptop session · open it for the result.",
            "tag":"tiller-turn-claude-laptop-a","threadId":"claude-laptop-a","kind":"turn","session":true,"actions":["lights",3,null],"ts":1}"""))
        val alert = (frame as AwayFrame.Alert).alert
        assertEquals("Turn finished · Fix login", alert.title)
        assertEquals("tiller-turn-claude-laptop-a", alert.tag)
        assertEquals("claude-laptop-a", alert.threadId)
        assertEquals(listOf("lights"), alert.actions)
        assertTrue(alert.isTurn && alert.session)
        assertNull(parseAwayFrame(notify("""{"body":"no title"}""")))
        assertNull(parseAwayFrame("""{"seq":2,"method":"item/agentMessage/delta","params":{"delta":"x"}}"""))
        assertNull(parseAwayFrame("not json"))
        assertNull(parseAwayFrame(""))
        // Defaults for an older helm: no tag, null thread, no kind.
        val bare = (parseAwayFrame(notify("""{"title":"Lights still on","threadId":null}""")) as AwayFrame.Alert).alert
        assertEquals("tiller-notify", bare.tag)
        assertNull(bare.threadId)
        assertFalse(bare.isTurn)
    }

    @Test fun automationFramesSayWhetherThePhoneMustCollectLocation() {
        assertEquals(AwayFrame.Automations("android-1", true),
            parseAwayFrame("""{"seq":9,"method":"tiller/automations","params":{"deviceId":"android-1","needs":{"location":true}}}"""))
        assertEquals(AwayFrame.Automations("android-1", false),
            parseAwayFrame("""{"seq":9,"method":"tiller/automations","params":{"deviceId":"android-1","needs":{}}}"""))
        assertNull(parseAwayFrame("""{"seq":9,"method":"tiller/automations","params":{"needs":{"location":true}}}"""))
    }

    @Test fun turnCardsGetTheirOwnChannelsAndStayQuietOnUpdate() {
        val conversation = AwayAlert("Turn finished · Garden plan", tag = "tiller-turn-hermes-a", kind = "turn")
        val watched = conversation.copy(tag = "tiller-turn-terminal-laptop-b", session = true)
        // An older helm: no kind, but the tag says it is a turn card.
        val legacy = AwayAlert("Turn finished", tag = "tiller-turn-hermes-a-turn-9")
        val approval = AwayAlert("Approval needed", tag = "tiller-approval-hermes-a-4")
        assertEquals(AwayChannel.AgentTurns, awayChannelFor(conversation))
        assertEquals(AwayChannel.SessionTurns, awayChannelFor(watched))
        assertEquals(AwayChannel.AgentTurns, awayChannelFor(legacy))
        assertEquals(AwayChannel.Alerts, awayChannelFor(approval))
        assertTrue(alertsOnlyOnce(watched))
        assertTrue(alertsOnlyOnce(conversation), "a conversation's next turn updates its card silently")
        assertTrue(alertsOnlyOnce(legacy))
        assertFalse(alertsOnlyOnce(approval))
        assertFalse(alertsOnlyOnce(AwayAlert("Scheduled update", tag = "tiller-delivery-24140")))
        assertTrue(approval.isPrompt)
        assertTrue(AwayAlert("Question from your assistant", tag = "tiller-clarify-claude-c-6").isPrompt)
        assertFalse(AwayAlert("Input needed", tag = "tiller-input-terminal-x-q").isPrompt, "live input has no pending list to check")
        assertFalse(conversation.isPrompt)
    }

    @Test fun pendingListParses() {
        val pending = parsePendingAlerts("""{"notifications":[{"title":"Approval needed","body":"b","tag":"tiller-approval-x-1","threadId":"x"}],"partial":true}""")!!
        assertEquals(listOf("tiller-approval-x-1"), pending.alerts.map { it.tag })
        assertTrue(pending.partial)
        assertFalse(parsePendingAlerts("""{"notifications":[]}""")!!.partial)
        assertNull(parsePendingAlerts("""{"error":"No such API endpoint."}"""), "an older helm answers 404 JSON")
        assertNull(parsePendingAlerts("<html>"))
    }

    private val turn = AwayAlert("Turn finished · Garden plan", tag = "tiller-turn-hermes-a", kind = "turn")
    private val answered = AwayAlert("Approval needed", tag = "tiller-approval-hermes-a-1")
    private val waiting = AwayAlert("Approval needed", tag = "tiller-approval-hermes-a-2")
    private val lost = AwayAlert("Question from your assistant", tag = "tiller-clarify-claude-b-3")
    private val alreadyShown = AwayAlert("Approval needed", tag = "tiller-approval-codex-c-4")

    @Test fun aReconnectDropsAnsweredPromptsAndRaisesOnlyThePendingOnesNeverShown() {
        val pending = PendingAlerts(listOf(waiting, lost, alreadyShown), partial = false)
        val raise = reconcileAlerts(listOf(turn, answered, waiting), pending, raised = { it.tag == alreadyShown.tag })
        assertEquals(listOf(turn.tag, waiting.tag, lost.tag), raise.map { it.tag })
    }

    @Test fun withoutAPendingListEveryReplayedAlertIsRaised() {
        // The helm predates /api/notify/pending, or the read failed: better a stale card than a lost one.
        assertEquals(listOf(turn, answered), reconcileAlerts(listOf(turn, answered), null, raised = { false }))
        // The laptop did not answer: its prompts may be missing from the list, so none is dropped.
        val partial = PendingAlerts(listOf(waiting), partial = true)
        assertEquals(listOf(turn.tag, answered.tag, waiting.tag), reconcileAlerts(listOf(turn, answered), partial, raised = { false }).map { it.tag })
    }

    @Test fun oneCardPerTagTheNewestAndALongGapIsCapped() {
        val first = turn.copy(title = "Turn finished · Garden plan")
        val second = turn.copy(title = "Turn failed · Garden plan")
        assertEquals(listOf(second), reconcileAlerts(listOf(first, second), PendingAlerts(emptyList(), false), raised = { false }))
        val many = (1..50).map { AwayAlert("Hermes update", tag = "tiller-delivery-$it") }
        val capped = reconcileAlerts(many, null, raised = { false }, limit = 20)
        assertEquals(20, capped.size)
        assertEquals("tiller-delivery-50", capped.last().tag)
        assertEquals("tiller-delivery-31", capped.first().tag)
    }

    @Test fun theLedgerRemembersRaisedPromptsBoundedByAgeAndCount() {
        val ledger = AlertLedger()
        ledger.record("tiller-approval-a-1", at = 1_000)
        ledger.record("tiller-approval-a-2", at = 2_000)
        val restored = AlertLedger.decode(ledger.encode())
        assertTrue(restored.has("tiller-approval-a-1") && restored.has("tiller-approval-a-2"))
        restored.prune(now = 1_000 + AlertLedger.TTL_MS + 1)
        assertFalse(restored.has("tiller-approval-a-1"))
        assertTrue(restored.has("tiller-approval-a-2"))
        val full = AlertLedger()
        for (i in 0 until AlertLedger.LIMIT + 5) full.record("tag-$i", at = i.toLong())
        assertEquals(AlertLedger.LIMIT, full.size)
        assertFalse(full.has("tag-0"))
        assertTrue(full.has("tag-${AlertLedger.LIMIT + 4}"))
        assertEquals(0, AlertLedger.decode("garbage").size)
        assertEquals(0, AlertLedger.decode(null).size)
    }

    @Test fun anAnsweredPromptIsForgottenSoAReusedIdAlertsAgain() {
        // Helm counters restart with each boot: approval 2 of this thread can come back as a new prompt.
        val ledger = AlertLedger()
        ledger.record(waiting.tag, at = 1)
        ledger.record(answered.tag, at = 1)
        ledger.retainOnly(setOf(waiting.tag))
        assertTrue(ledger.has(waiting.tag), "still waiting: never raised twice")
        assertFalse(ledger.has(answered.tag))
        val reused = PendingAlerts(listOf(answered), partial = false)
        assertEquals(listOf(answered.tag), reconcileAlerts(emptyList(), reused, raised = { ledger.has(it.tag) }).map { it.tag })
    }
}
