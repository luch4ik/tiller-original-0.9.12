package online.luchik.helm.state

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmEvent
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A Hermes turn watched live, then re-read (a reconnect after a helm restart
 * resyncs the open thread): the live rows carry the run's ids
 * (`hermes-msg-<run>`), the reopened transcript the gateway's (`hist-*`), so
 * nothing matches by id. The transcript is the truth for every finished turn.
 */
class HermesFlowTest {
    private val thread = "hermes-flow"
    private var seq = 0L

    private fun event(method: String, params: JsonObject) = HelmEvent(seq = ++seq, method = method, params = params)

    private fun ChatStore.live(method: String, build: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit) =
        apply(event(method, buildJsonObject { put("threadId", thread); build() }))

    private fun ChatStore.watchTurn(clientId: String, turnId: String, run: String, reply: String) {
        pushLocal(ItemState("local-$clientId", "userMessage", buildJsonObject {
            put("clientId", clientId)
            put("content", buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", "question") }) })
        }))
        live("turn/started") { put("turn", buildJsonObject { put("id", turnId) }) }
        live("item/started") {
            put("turnId", turnId)
            put("item", buildJsonObject { put("id", "hermes-think-$run-1"); put("type", "reasoning"); put("status", "inProgress") })
        }
        live("item/reasoning/textDelta") { put("itemId", "hermes-think-$run-1"); put("contentIndex", 0); put("delta", "weigh it") }
        live("item/completed") {
            put("turnId", turnId)
            put("item", buildJsonObject {
                put("id", "hermes-think-$run-1"); put("type", "reasoning"); put("status", "completed")
                put("summary", buildJsonArray {}); put("content", buildJsonArray { add("weigh it") })
            })
        }
        live("item/started") {
            put("turnId", turnId)
            put("item", buildJsonObject { put("id", "hermes-msg-$run"); put("type", "agentMessage"); put("text", "") })
        }
        live("item/agentMessage/delta") { put("itemId", "hermes-msg-$run"); put("delta", reply) }
        live("item/completed") {
            put("turnId", turnId)
            put("item", buildJsonObject { put("id", "hermes-msg-$run"); put("type", "agentMessage"); put("text", reply) })
        }
        live("turn/completed") { put("turn", buildJsonObject { put("id", turnId); put("status", "completed") }) }
    }

    private fun transcript(vararg turns: Pair<String, String>) = buildJsonObject {
        put("turns", buildJsonArray {
            var index = 0
            turns.forEach { (question, reply) ->
                listOf(
                    buildJsonObject {
                        put("id", "hist-item-$index"); put("type", "userMessage")
                        put("content", buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", question) }) })
                    },
                    buildJsonObject {
                        put("id", "hist-think-${index + 1}"); put("type", "reasoning"); put("status", "completed")
                        put("summary", buildJsonArray {}); put("content", buildJsonArray { add("weigh it") })
                    },
                    buildJsonObject { put("id", "hist-item-${index + 2}"); put("type", "agentMessage"); put("text", reply) },
                ).forEach { row ->
                    add(buildJsonObject { put("id", "hist-${index++}"); put("status", "completed"); put("items", buildJsonArray { add(row) }) })
                }
            }
        })
    }

    @Test fun reReadingAFinishedTurnDoesNotShowItTwice() {
        val chat = ChatStore()
        chat.resetTo(thread, null)
        chat.watchTurn("c1", "turn-1", "run1", "answer one")
        chat.hydrate(thread, transcript("question" to "answer one"))
        assertEquals(
            listOf("userMessage", "reasoning", "agentMessage"),
            chat.items.map { it.type },
            chat.items.joinToString { "${it.id}:${it.type}" },
        )
    }

    @Test fun aTurnStillRunningDuringTheReReadKeepsItsLiveRows() {
        val chat = ChatStore()
        chat.resetTo(thread, null)
        chat.watchTurn("c1", "turn-1", "run1", "answer one")
        chat.pushLocal(ItemState("local-c2", "userMessage", buildJsonObject {
            put("clientId", "c2")
            put("content", buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", "second") }) })
        }))
        chat.live("turn/started") { put("turn", buildJsonObject { put("id", "turn-2") }) }
        chat.live("item/started") {
            put("turnId", "turn-2")
            put("item", buildJsonObject { put("id", "hermes-msg-run2"); put("type", "agentMessage"); put("text", "") })
        }
        chat.live("item/agentMessage/delta") { put("itemId", "hermes-msg-run2"); put("delta", "partial") }
        // The gateway has not stored turn 2 yet: only turn 1 comes back.
        chat.hydrate(thread, transcript("question" to "answer one"))
        assertEquals(
            listOf("hist-item-0", "hist-think-1", "hist-item-2", "local-c2", "hermes-msg-run2"),
            chat.items.map { it.id },
        )
        assertEquals("partial", chat.byId("hermes-msg-run2")!!.text)
    }

    @Test fun aThinkingRowShowsItsStreamedTextOnceAndSaysHowLongItTook() {
        val row = ItemState("t", "reasoning", buildJsonObject {
            put("startedAtMs", 10_000); put("completedAtMs", 16_400)
            put("summary", buildJsonArray { add("the reply, relayed by an older helm") })
            put("content", buildJsonArray { add("weigh both branches") })
        })
        assertEquals("weigh both branches", reasoningTextOf(row))
        assertEquals("Thought for 6 s", reasoningLabel(row, live = false))
        assertEquals("Thinking", reasoningLabel(row, live = true))
        val reopened = ItemState("h", "reasoning", buildJsonObject { put("content", buildJsonArray { add("stored") }) })
        assertEquals("Thought", reasoningLabel(reopened, live = false))
        val summaryOnly = ItemState("s", "reasoning", buildJsonObject { put("summary", buildJsonArray { add("only this") }) })
        assertEquals("only this", reasoningTextOf(summaryOnly))
    }
}
