package online.luchik.helm.state

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlin.test.*

/** Questions live laptop terminals are parked on, as the helm sends them since 2026-10-24. */
class LiveClarifyTest {
    private fun json(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    @Test fun liveTerminalQuestionCarriesItsHeaderAndOptionDescriptions() {
        val clarify = parseClarify(json("""
            {"id":2345678901,"threadId":"claude-abc","question":"Which color?","choices":["Red","Blue"],"multiSelect":true,
             "header":"Color","options":[{"label":"Red","description":"A warm color"},{"label":"Blue","description":null},
             {"label":"Gone","description":"not offered"}]}
        """.trimIndent()))!!
        assertEquals(2345678901L, clarify.id)
        assertEquals("claude-abc", clarify.threadId)
        assertEquals(listOf("Red", "Blue"), clarify.choices)
        assertTrue(clarify.multiSelect)
        assertEquals("Color", clarify.header)
        assertEquals(mapOf("Red" to "A warm color"), clarify.details)
    }

    @Test fun rowsWithoutTheNewFieldsParseAsBefore() {
        val clarify = parseClarify(json("""{"id":9000001,"threadId":"hermes-x","question":"Which file?","choices":["a.ts", " "]}"""))
        assertEquals(Clarify(9000001, "hermes-x", "Which file?", listOf("a.ts"), false), clarify)
        assertNull(parseClarify(json("""{"question":"no id"}""")))
        assertNull(parseClarify(json("""{"id":1,"header":"  ","question":"q"}"""))!!.header)
    }

    @Test fun laptopPromptRangeMatchesTheBridge() {
        assertTrue(isLaptopPrompt(-LAPTOP_PROMPT_OFFSET - 7))
        assertFalse(isLaptopPrompt(9_000_001L))
        assertFalse(isLaptopPrompt(2_345_678_901L), "a live terminal question on the laptop helm itself")
    }

    @Test fun promptListsSayWhenTheLaptopShareIsOnlyItsLastReport() = runBlocking {
        LoopbackHelm { path, _, _ ->
            when (path) {
                "/api/clarifies" -> 200 to """{"clarifies":[{"id":-1000000000007,"threadId":"claude-laptop-x","question":"q"}],"partial":true}"""
                "/api/approvals" -> 200 to """{"approvals":[]}"""
                else -> 200 to "{}"
            }
        }.use { helm ->
            val clarifies = helm.client.clarifyList()
            assertTrue(clarifies.partial)
            assertEquals(listOf(-1_000_000_000_007L), clarifies.rows.mapNotNull { it.long("id") })
            assertFalse(helm.client.approvalList().partial)
        }
    }
}
