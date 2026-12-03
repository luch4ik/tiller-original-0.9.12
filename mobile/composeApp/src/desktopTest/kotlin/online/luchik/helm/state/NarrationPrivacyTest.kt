package online.luchik.helm.state
import kotlin.test.*
class NarrationPrivacyTest {
    @Test fun multiMegabyteOutputIsBoundedBeforeRedaction() {
        val item = ItemState("large-tool", "commandExecution", kotlinx.serialization.json.buildJsonObject {
            put("status", kotlinx.serialization.json.JsonPrimitive("completed"))
        }).apply { output = "x".repeat(4_000_000) }
        repeat(25) { narrationInput(item) }
        val times = List(11) {
            val start = System.nanoTime()
            val result = narrationInput(item)!!
            assertTrue(result.output.length <= 1600)
            System.nanoTime() - start
        }.sorted()
        assertTrue(times[5] < 5_000_000L, "median redaction took ${times[5] / 1_000_000.0} ms")
    }
    @Test fun reconnectSnapshotOnlyUsesExplicitRunState() {
        val chat = ChatStore().apply { running = true; activeItemId = "old-tool" }
        chat.reconcileRun(kotlinx.serialization.json.JsonObject(emptyMap()))
        assertTrue(chat.running)
        chat.reconcileRun(kotlinx.serialization.json.Json.parseToJsonElement("""{"running":false}""") as kotlinx.serialization.json.JsonObject)
        assertFalse(chat.running)
        assertNull(chat.activeItemId)
    }
    @Test fun fallbackNeverPrintsArgumentsAndSkillIsOnlyPreparation() {
        fun item(tool: String, status: String) = ItemState("tool", "dynamicToolCall", kotlinx.serialization.json.Json.parseToJsonElement("""{"tool":"$tool","status":"$status","arguments":{"command":"secret payload"}}""") as kotlinx.serialization.json.JsonObject)
        assertEquals(Narration("Running command", ""), fallbackNarration(item("terminal", "inProgress")))
        assertEquals("Skill guidance loaded", fallbackNarration(item("skill_view", "completed")).done)
        assertEquals("Failed", fallbackNarration(item("terminal", "failed")).done)
        assertEquals("Declined", fallbackNarration(item("terminal", "declined")).done)
    }
    @Test fun stripsCredentialsBeforeClipping() {
        for (text in listOf("Authorization: Bearer fixture-secret", "API_KEY=fixture-secret", "{\"token\":\"fixture-secret\"}", "https://user:user@example.invalid")) {
            assertFalse(redactNarration(text).contains("fixture-secret"))
        }
        assertEquals("npm test", redactNarration("npm test"))
    }
}
