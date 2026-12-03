package online.luchik.helm.state

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmEvent
import kotlin.test.Test
import kotlin.test.assertEquals

/** `/img`, `/tts`, `/video` results and `!` output vanished from Hermes chats on the next re-read. */
class LocalRowsTest {
    private val thread = "hermes-local"
    private var seq = 0L

    private fun event(method: String, build: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit) =
        HelmEvent(seq = ++seq, method = method, params = buildJsonObject { put("threadId", thread); build() })

    private fun text(value: String) = buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", value) }) }

    /** The gateway's history: one turn per exchange, every row renamed `hist-*`. */
    private fun transcript(vararg exchanges: Pair<String, String>): JsonObject = buildJsonObject {
        put("turns", buildJsonArray {
            exchanges.forEachIndexed { index, (question, reply) ->
                add(buildJsonObject {
                    put("id", "hist-turn-$index"); put("status", "completed")
                    put("items", buildJsonArray {
                        add(buildJsonObject { put("id", "hist-user-$index"); put("type", "userMessage"); put("content", text(question)) })
                        add(buildJsonObject { put("id", "hist-msg-$index"); put("type", "agentMessage"); put("text", reply) })
                    })
                })
            }
        })
    }

    @Test fun aHermesReReadKeepsThisDevicesOwnRowsWhereTheyWere() {
        val chat = ChatStore()
        chat.resetTo(thread, null)
        chat.hydrate(thread, transcript("draw a fox" to "Here is a plan."))
        chat.pushLocal(ItemState("gen-1", "tiller/gen", buildJsonObject { put("kind", "image"); put("prompt", "a fox"); put("status", "done") }))
        chat.pushLocal(ItemState("term-1", "tiller/term", buildJsonObject { put("command", "ls"); put("exitCode", 0) }))
        // A second exchange, watched live under the run's own ids.
        chat.pushLocal(ItemState("local-c2", "userMessage", buildJsonObject { put("clientId", "c2"); put("content", text("thanks")) }))
        chat.apply(event("turn/started") { put("turn", buildJsonObject { put("id", "hermes-turn-c2") }) })
        chat.apply(event("item/completed") {
            put("turnId", "hermes-turn-c2")
            put("item", buildJsonObject { put("id", "hermes-msg-run2"); put("type", "agentMessage"); put("text", "Anytime.") })
        })
        chat.apply(event("turn/completed") { put("turn", buildJsonObject { put("id", "hermes-turn-c2"); put("status", "completed") }) })

        chat.hydrate(thread, transcript("draw a fox" to "Here is a plan.", "thanks" to "Anytime."))
        val expected = listOf("hist-user-0", "hist-msg-0", "gen-1", "term-1", "hist-user-1", "hist-msg-1")
        assertEquals(expected, chat.items.map { it.id })
        // Still addressable, and a second re-read changes nothing.
        chat.hydrate(thread, transcript("draw a fox" to "Here is a plan.", "thanks" to "Anytime."))
        assertEquals(expected, chat.items.map { it.id })
    }
}
