package online.luchik.helm.state

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SessionNamingTest {
    private val settings = Json.parseToJsonElement("""{
        "enabled":true,"configured":true,"model":"deepseek-v4.1-flash",
        "models":[{"id":"deepseek-v4.1-flash","label":"DeepSeek V4.1 Flash"},
                  {"id":"qwen3.8-flash","label":"Qwen 3.8 Flash"}],
        "pending":2,"error":null
    }""").jsonObject

    @Test fun parsesIndependentNamingModelWithoutSubstitution() {
        val parsed = parseSessionNaming(settings)
        assertEquals("deepseek-v4.1-flash", parsed.model)
        assertTrue(parsed.enabled)
        assertTrue(parsed.configured)
        assertEquals(2, parsed.pending)
        assertEquals(listOf("deepseek-v4.1-flash", "qwen3.8-flash"), parsed.models.map { it.id })
    }

    @Test fun explicitDisabledStateAndModelFailureArePreserved() {
        val parsed = parseSessionNaming(JsonObject(settings + mapOf(
            "enabled" to JsonPrimitive(false),
            "model" to JsonPrimitive("qwen3.8-flash"),
            "error" to JsonPrimitive("Naming failed. No other model was used."),
        )))
        assertFalse(parsed.enabled)
        assertEquals("qwen3.8-flash", parsed.model)
        assertEquals("Naming failed. No other model was used.", parsed.error)
    }

    @Test fun malformedSettingsDoNotMasqueradeAsDisabledOrDifferentModel() {
        for (body in listOf(
            JsonObject(emptyMap()),
            JsonObject(settings - "enabled"),
            JsonObject(settings + ("pending" to JsonPrimitive(-1))),
            JsonObject(settings + ("enabled" to JsonPrimitive("true"))),
            JsonObject(settings + ("pending" to JsonPrimitive("2"))),
            JsonObject(settings + ("error" to JsonPrimitive(false))),
            JsonObject(settings + ("model" to JsonPrimitive("another-model"))),
        )) assertFails { parseSessionNaming(body) }
    }
}
