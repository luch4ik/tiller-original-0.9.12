package online.luchik.helm.state

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmEvent
import online.luchik.helm.ui.steerDeliveryLabel
import kotlin.test.*

/**
 * `tiller/steerUndelivered`: a Hermes run ended with the owner's mid-turn correction still queued
 * (the gateway's `pending_steer`). The bubble used to keep saying "correction accepted · may wait
 * for tools" for words the model never read (2026-10-24 audit).
 */
class SteerUndeliveredTest {
    private fun undelivered(threadId: String, text: String) = HelmEvent(1, "tiller/steerUndelivered", buildJsonObject {
        put("threadId", threadId); put("turnId", "hermes-turn-1"); put("text", text)
    })

    private fun ChatStore.ask(id: String, text: String) =
        ItemState("local-$id", "userMessage", null).also { it.text = text; pushLocal(it) }

    private fun ChatStore.steer(id: String, text: String) = ItemState("local-$id", "userMessage", null).also {
        it.text = text
        it.steered = true
        it.steerDelivery = "accepted"
        pushLocal(it)
    }

    @Test fun theCorrectionTheRunNeverReadSaysSoAndWaitsToBeSentAgain() {
        val chat = ChatStore()
        chat.resetTo("hermes-open", null)
        chat.ask("ask", "plan my week")
        val kitchen = chat.steer("s1", "Use the kitchen")
        val short = chat.steer("s2", "and keep it short")

        chat.apply(undelivered("hermes-other", "Use the kitchen"))
        assertEquals("accepted", kitchen.steerDelivery, "another thread's report changes nothing here")
        assertNull(chat.undeliveredSteer)

        chat.apply(undelivered("hermes-open", "Use the kitchen"))
        assertEquals("undelivered", kitchen.steerDelivery)
        assertEquals("accepted", short.steerDelivery, "only the correction it names")
        assertEquals("Use the kitchen", chat.undeliveredSteer, "the words wait to be sent as a new message")
        assertEquals("not delivered · edit and send again", steerDeliveryLabel(kitchen.steerDelivery))
        assertNotEquals(steerDeliveryLabel("accepted"), steerDeliveryLabel(kitchen.steerDelivery))

        chat.resetTo("hermes-next", null)
        assertNull(chat.undeliveredSteer, "it belongs to the conversation it came from")
    }

    @Test fun joinedCorrectionsAreEachMarkedAndNothingIsMarkedOnAGuess() {
        val chat = ChatStore()
        chat.resetTo("hermes-open", null)
        chat.ask("old", "first question")
        val earlier = chat.steer("old-steer", "Use the kitchen")
        chat.ask("ask", "second question")
        val one = chat.steer("s1", "Use the kitchen")
        val two = chat.steer("s2", "and keep it short")
        val failed = chat.steer("s3", "never sent").also { it.steerDelivery = "failed" }

        chat.apply(undelivered("hermes-open", "Use the kitchen\n\nand keep it short"))
        assertEquals("undelivered", one.steerDelivery)
        assertEquals("undelivered", two.steerDelivery)
        assertEquals("accepted", earlier.steerDelivery, "an earlier strand's correction was answered in its own turn")
        assertEquals("failed", failed.steerDelivery)

        val chat2 = ChatStore()
        chat2.resetTo("hermes-open", null)
        chat2.ask("ask", "question")
        val unrelated = chat2.steer("s1", "something else entirely")
        chat2.apply(undelivered("hermes-open", "Use the kitchen"))
        assertEquals("accepted", unrelated.steerDelivery, "no row names those words: none is marked")
        assertEquals("Use the kitchen", chat2.undeliveredSteer, "the line above the composer still offers them")
    }
}
