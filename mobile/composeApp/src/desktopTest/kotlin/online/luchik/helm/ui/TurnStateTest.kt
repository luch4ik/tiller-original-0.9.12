package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import online.luchik.helm.state.ItemState

class TurnStateTest {
    @Test fun localCommandAndGenerationUseTheirOwnCompletionReceipt() {
        val command = ItemState("command", "tiller/term", null)
        val group = TurnGroup("local", null, listOf(command))
        assertEquals(TurnPhase.Running, phaseOf(group, true, false))
        command.status = "completed"
        assertEquals(TurnPhase.Resolved, phaseOf(group, true, false))
        command.status = "failed"
        assertEquals(TurnPhase.Failed, phaseOf(group, true, false))
        val image = ItemState("image", "tiller/gen", null).apply { status = "done" }
        assertEquals(TurnPhase.Resolved, phaseOf(TurnGroup("image", null, listOf(image)), true, false))
        assertEquals(TurnPhase.Unknown, phaseOf(TurnGroup("mixed", null, listOf(image, ItemState("answer", "agentMessage", null))), true, false))
    }
    @Test fun nestedHermesOutputUnwrapsButPreservesExitAndError() {
        val inner = kotlinx.serialization.json.Json.parseToJsonElement("""{"output":"/root","exit_code":0,"error":null}""")
        val content = kotlinx.serialization.json.buildJsonObject {
            put("type", kotlinx.serialization.json.JsonPrimitive("text"))
            put("text", kotlinx.serialization.json.JsonPrimitive(inner.toString()))
        }
        assertEquals("/root\n\nexit_code: 0", toolEvidenceText(content))
        val failed = kotlinx.serialization.json.Json.parseToJsonElement("""{"output":"","exit_code":1,"error":"denied"}""")
        assertEquals("exit_code: 1\nerror: denied", toolEvidenceText(failed))
    }
    @Test fun toolInputIsFormattedWithoutDroppingFields() {
        val args = kotlinx.serialization.json.Json.parseToJsonElement("""{"text":"hello","options":{"enabled":false}}""")
        val formatted = toolArgumentsText(args)
        assertEquals(true, formatted.contains("\n"))
        assertEquals(args, kotlinx.serialization.json.Json.parseToJsonElement(formatted))
        assertEquals(formatted, toolArgumentsText(kotlinx.serialization.json.JsonPrimitive(args.toString())))
        assertEquals("{incomplete", toolArgumentsText(kotlinx.serialization.json.JsonPrimitive("{incomplete")))
        assertEquals("", toolArgumentsText(kotlinx.serialization.json.JsonNull))
    }

    @Test fun toolPreviewUsesOnlyDescriptiveFields() {
        val args = kotlinx.serialization.json.Json.parseToJsonElement("""{"cmd":"rg\n  --files","token":"not a summary"}""")
        assertEquals("rg --files", toolInputPreview(args))
        assertEquals("rg --files", toolInputPreview(kotlinx.serialization.json.JsonPrimitive(args.toString())))
        assertEquals("", toolInputPreview(kotlinx.serialization.json.Json.parseToJsonElement("""{"token":"not a summary"}""")))
    }

    @Test fun toolFailureFlagsAreNotToolContent() {
        fun tool(json: String) = ItemState("tool", "dynamicToolCall",
            kotlinx.serialization.json.Json.parseToJsonElement(json) as kotlinx.serialization.json.JsonObject)
        val ok = tool("""{"status":"completed","error":false,"result":false}""")
        assertEquals(false, receiptFailed(ok))
        assertEquals(null, toolErrorText(ok.raw))
        assertEquals(false, receiptFailed(tool("""{"error":null}""")))
        assertEquals(true, receiptFailed(tool("""{"success":false}""")))
        assertEquals(true, receiptFailed(tool("""{"error":true}""")))
        assertEquals(true, receiptFailed(tool("""{"error":{"message":"failed"}}""")))
        assertEquals("timeout", toolErrorText(tool("""{"error":"timeout"}""").raw))
        assertEquals(true, receiptFailed(ItemState("cmd", "commandExecution", null).apply { status = "failed" }))
    }

    @Test fun toolEvidenceShowsTextWithoutJsonWrapperOrSilentTruncation() {
        val text = "actual tool output\n".repeat(500)
        val content = kotlinx.serialization.json.buildJsonArray {
            add(kotlinx.serialization.json.buildJsonObject {
                put("type", kotlinx.serialization.json.JsonPrimitive("text"))
                put("text", kotlinx.serialization.json.JsonPrimitive(text))
            })
        }
        assertEquals(text, toolEvidenceText(content))
        assertEquals("false", toolEvidenceText(kotlinx.serialization.json.JsonPrimitive(false)))
    }

    @Test fun absenceOfActivityIsNotProofOfCompletion() {
        val item = ItemState("answer", "agentMessage", null)
        val group = TurnGroup("turn", null, listOf(item))
        assertEquals(TurnPhase.Unknown, phaseOf(group, true, false))
        item.turnStatus = "failed"
        assertEquals(TurnPhase.Failed, phaseOf(group, true, false))
        item.turnStatus = "completed"
        assertEquals(TurnPhase.Resolved, phaseOf(group, true, false))
        assertEquals(TurnPhase.Running, phaseOf(group, true, true))
    }

    @Test fun steeringStaysInsideTheOriginalTurn() {
        val initial = ItemState("u1", "userMessage", null)
        val answer = ItemState("a1", "agentMessage", null)
        val steer = ItemState("u2", "userMessage", null).apply { steered = true }
        val next = ItemState("u3", "userMessage", null)
        val groups = groupTurns(listOf(initial, answer, steer, next))
        assertEquals(2, groups.size)
        assertEquals(listOf(answer, steer), groups.first().items)
        assertEquals(next, groups.last().user)
    }

    @Test fun toolsRemainBetweenTheUpdatesThatSurroundThem() {
        val rows = listOf(
            ItemState("u", "userMessage", null),
            ItemState("update", "agentMessage", null),
            ItemState("tool", "dynamicToolCall", null),
            ItemState("update2", "agentMessage", null),
            ItemState("shell", "commandExecution", null),
            ItemState("answer", "agentMessage", null),
        )
        assertEquals(rows.drop(1), groupTurns(rows).single().items)
    }
}
