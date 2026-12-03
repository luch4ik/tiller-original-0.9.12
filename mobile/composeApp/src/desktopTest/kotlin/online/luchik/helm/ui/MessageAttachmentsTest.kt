package online.luchik.helm.ui

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.MAX_ATTACHMENT_COUNT
import online.luchik.helm.state.PendingAttachment
import online.luchik.helm.state.attachmentInput
import online.luchik.helm.state.terminalAttachmentInput
import online.luchik.helm.state.terminalEchoContent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MessageAttachmentsTest {
    private fun content(vararg parts: JsonObject): JsonObject = buildJsonObject {
        put("content", buildJsonArray { parts.forEach { add(it) } })
    }

    @Test
    fun userDocumentsAudioAndVideoHaveInlineAttachmentsWithOriginalNames() {
        for (name in listOf("report final.pdf", "clip.mp4", "voice.m4a", "table.csv", "archive.zip", "slides.pptx", "README")) {
            val file = PendingAttachment("fixture", name, 4, false, "/state/uploads/uuid.${name.substringAfterLast('.', "bin")}")
            val part = attachmentInput(file)
            val result = messageAttachments(content(part), part["text"].toString())
            assertEquals(1, result.size, name)
            assertEquals(file.path, result.single().path)
            assertEquals(name, result.single().name)
            assertFalse(result.single().structured)
        }
    }

    @Test
    fun terminalFileEchoesAreNotTreatedAsImagesAndKeepTheirNames() {
        val file = PendingAttachment("fixture", "report final.pdf", 4, false, "/state/uploads/uuid.pdf")
        val raw = buildJsonObject { put("content", terminalEchoContent("inspect", emptyList(), listOf(terminalAttachmentInput(file)))) }
        val result = messageAttachments(raw, "inspect").single()
        assertEquals("report final.pdf", result.name)
        assertTrue(result.structured)
        assertEquals(ArtifactKind.File, artifactSpec(result.path).kind)
    }

    @Test
    fun duplicateHydratedReferencesAreDeduplicatedAndAllTwentyFilesRemainVisible() {
        val parts = (1..MAX_ATTACHMENT_COUNT + 2).map { index ->
            attachmentInput(PendingAttachment("$index", "file-$index.txt", 4, false, "/state/uploads/$index.txt"))
        }
        val result = messageAttachments(content(*parts.toTypedArray()), "Attached file: [file-1.txt](/state/uploads/1.txt)")
        assertEquals(MAX_ATTACHMENT_COUNT, result.size)
        assertEquals("/state/uploads/1.txt", result.first().path)
        assertEquals("/state/uploads/20.txt", result.last().path)
    }

    @Test
    fun arbitraryProseAndExternalOrEscapingReferencesDoNotBecomeUploads() {
        assertTrue(messageAttachments(null, "Do not open /tmp/report.pdf or https://outside.test/photo.png").isEmpty())
        for (path in listOf("https://outside.test/photo.png", "//outside.test/photo.png", "/tmp/../etc/passwd")) {
            val part = buildJsonObject { put("type", "localImage"); put("path", path) }
            assertTrue(messageAttachments(content(part), "Attached file: [photo]($path)").isEmpty(), path)
        }
        assertNull(normalizeArtifactPath("//outside.test/photo.png"))
    }

    @Test
    fun textMentionedLaptopArtifactsUseTheirHostWithoutChangingTranscriptText() {
        assertEquals("/__tiller_laptop__/tmp/photo.jpg", artifactMediaPath("/tmp/photo.jpg", "terminal-laptop-fixture"))
        assertEquals("/__tiller_laptop__/tmp/photo.jpg", artifactMediaPath("/__tiller_laptop__/tmp/photo.jpg", "claude-laptop-fixture"))
        assertEquals("/hermes-media/fixture.mp4", artifactMediaPath("/hermes-media/fixture.mp4", "terminal-laptop-fixture"))
        assertEquals("/tmp/photo.jpg", artifactMediaPath("/tmp/photo.jpg", "hermes-fixture"))
        assertEquals("/tmp/photo.jpg", artifactMediaPath("/tmp/photo.jpg", null))
    }

    @Test
    fun hermesAttachmentUrlsLoadThroughTheHelmAndOtherUrlsStayOut() {
        val hermes = buildJsonObject { put("type", "image"); put("url", "https://hermes.legacy.example.invalid/files/photo.jpg") }
        val outside = buildJsonObject { put("type", "image"); put("url", "https://outside.test/photo.png") }
        val result = messageAttachments(content(hermes, outside), "")
        assertEquals(1, result.size)
        assertTrue(result.single().path.startsWith("/hermes-media/"))
        assertTrue(result.single().structured)
    }
}
