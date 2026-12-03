package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import online.luchik.helm.usableTranscription
import online.luchik.helm.state.Approval
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class AuditRegressionTest {
    @Test fun approvalExposesTheActualCommand() {
        val approval = Approval(7, "hermes/approval", buildJsonObject { put("command", "pwd") })
        assertEquals("Run a command" to "pwd", describeApproval(approval))
    }
    @Test fun punctuationIsNotSpeech() {
        listOf("", "  ", ".", "...", "?!", "♪").forEach { assertNull(usableTranscription(it)) }
        assertEquals("שלום", usableTranscription(" שלום "))
        assertEquals("Привет", usableTranscription("Привет"))
        assertEquals("7", usableTranscription("7"))
    }
    @Test fun hermesPathsHaveOneCanonicalIdentity() {
        val raw = "/root/.hermes/cache/images/example.png"
        val canonical = normalizeArtifactPath(raw)!!
        assertTrue(canonical.startsWith("/hermes-media/"))
        assertEquals(canonical, normalizeArtifactPath(canonical))
        assertEquals("Generated media.png", artifactSpec(canonical).fileName)
        assertEquals("/tmp/example.png", normalizeArtifactPath("/tmp/example.png"))
    }
    @Test fun tableCellsAreStructuredAndEscapedPipesPreserved() {
        assertEquals(listOf(listOf("Name", "Count"), listOf("Apples", "4")),
            markdownTableRows("| Name | Count |\n| --- | --- |\n| Apples | 4 |"))
        assertEquals(listOf(listOf("a|b", "2")), markdownTableRows("| a\\|b | 2 |"))
    }
}
