package online.luchik.helm.ui

import kotlinx.serialization.json.*
import kotlin.test.*

class ToolImagesTest {
    private val url = "data:image/png;base64,aGVsbG8="
    private fun envelope(url: String = this.url) = buildJsonObject {
        put("_multimodal", true)
        putJsonArray("content") {
            add(buildJsonObject { put("type", "text"); put("text", "Image loaded into your context") })
            add(buildJsonObject { put("type", "image_url"); putJsonObject("image_url") { put("url", url) } })
        }
    }
    @Test fun nativeEnvelopeShowsSummaryAndPreviewWithoutEncodedBytes() {
        assertEquals(listOf(url), toolImages(envelope()))
        assertEquals("Image supplied to the model", toolEvidenceText(envelope()))
        assertFalse(toolArgumentsText(envelope()).contains("aGVsbG8="))
    }
    @Test fun hermesJsonInsideTextBlocksIsUnwrapped() {
        val wrapped = buildJsonArray { add(buildJsonObject {
            put("type", "text"); put("text", envelope().toString())
        }) }
        assertEquals(listOf(url), toolImages(wrapped))
        assertEquals("Image supplied to the model", toolEvidenceText(wrapped))
    }
    @Test fun malformedAndRemotePayloadsCannotTriggerFetches() {
        assertTrue(toolImages(JsonPrimitive("{incomplete")).isEmpty())
        assertTrue(toolImages(envelope("https://example.org/private.png")).isEmpty())
        assertTrue(toolImages(Json.parseToJsonElement("""{"type":"image_url","image_url":{"url":[]}}""")).isEmpty())
    }
    @Test fun previewsAreDeduplicatedAndBounded() {
        assertEquals(listOf(url), toolImages(JsonArray(listOf(envelope(), envelope()))))
        assertTrue(toolImages(envelope("data:image/png;base64," + "a".repeat(6 * 1024 * 1024))).isEmpty())
        assertEquals(3, toolImages(JsonArray((1..5).map { envelope("data:image/png;base64,$it") })).size)
    }
    @Test fun encodedOutputKeepsErrorsButOmitsMedia() {
        val result = buildJsonObject { put("output", envelope().toString()); put("exit_code", 1); put("error", "denied") }
        val text = toolEvidenceText(result)
        assertTrue(text.contains("Image supplied"))
        assertTrue(text.contains("error: denied"))
        assertFalse(text.contains("base64"))
    }
    @Test fun partialAndUnrecognizedJsonStillHidesDataUrls() {
        assertFalse(toolEvidenceText(JsonPrimitive("broken {\"url\":\"$url")).contains("aGVsbG8"))
        assertEquals("ordinary output", hideEmbeddedData("ordinary output"))
    }
    @Test fun truncatedGatewayEnvelopeGetsReadableSummary() {
        val partial = envelope().toString().substringBefore("aGVsbG8") + "aGV…\n[Gateway truncated this result]"
        val shown = toolEvidenceText(JsonPrimitive(partial))
        assertTrue(shown.startsWith("Image supplied to the model"))
        assertTrue(shown.contains("truncated"))
        assertFalse(shown.contains("base64"))
        assertFalse(shown.contains("_multimodal"))
        assertNull(truncatedVisionSummary(JsonPrimitive("ordinary failure [Gateway truncated this result]")))
    }
}
