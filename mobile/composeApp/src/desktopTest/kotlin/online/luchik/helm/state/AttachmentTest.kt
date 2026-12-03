package online.luchik.helm.state

import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import online.luchik.helm.MAX_ATTACHMENT_BYTES
import online.luchik.helm.attachmentSizeError
import online.luchik.helm.net.HelmClient
import online.luchik.helm.ui.extractArtifactPathsFromText
import kotlin.test.*

class AttachmentTest {
    @Test fun pickerResultsBelongToTheConversationThatOpenedThePicker() {
        val http = HttpClient(OkHttp)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val session = HelmSession(HelmClient(http, "http://127.0.0.1:1", "test"), scope)
            var added = false
            val receive = session.attachmentReceiver { added = true }
            session.newThread()
            receive(online.luchik.helm.FilePickResult(
                files = listOf(online.luchik.helm.PickedFile("old-chat.txt", byteArrayOf(1))),
                errors = listOf("Old picker error"),
            ))
            assertTrue(session.pendingAttachments.isEmpty())
            assertNull(session.chat.notice)
            assertFalse(added)
        } finally { scope.cancel(); http.close() }
    }

    @Test fun terminalUploadsUseTheValidatedFilePartForAllFileTypes() {
        val file = PendingAttachment("fixture", "report.pdf", 4, false, "/state/uploads/document.pdf")
        val input = terminalAttachmentInput(file)
        assertEquals("localImage", input.str("type"))
        assertEquals(file.path, input.str("path"))
        assertEquals(file.name, input.str("name"))
        assertEquals("text", attachmentInput(file).str("type"))
    }

    @Test fun clarificationWaitsForUploadsAndPreservesRetryState() {
        val http = HttpClient(OkHttp)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val session = HelmSession(HelmClient(http, "http://127.0.0.1:1", "test"), scope)
            val pending = PendingAttachment("photo", "camera.jpg", 10, true)
            session.pendingAttachments += pending
            var error: String? = null
            session.answerClarify(Clarify(1, "hermes-test", "Show a photo", emptyList(), false), "", listOf(pending)) { error = it }
            assertTrue(error!!.contains("Wait for uploads"))
            assertEquals(listOf(pending), session.pendingAttachments.toList())
        } finally { scope.cancel(); http.close() }
    }
    @Test fun onlySupportedRasterExtensionsBecomeImageInputs() {
        for (name in listOf("photo.JPG", "photo.jpeg", "photo.png", "photo.webp", "photo.gif")) {
            assertTrue(attachmentIsImage(name), name)
        }
        for (name in listOf("report.pdf", "mesh.glb", "vector.svg", "photo.heic", "audio.mp3", "archive.zip", "README", "photo.png.exe")) {
            assertFalse(attachmentIsImage(name), name)
        }
    }

    @Test fun phonePhotosHaveACompatibleJpegNameWithoutChangingOtherFiles() {
        assertEquals("portrait.jpg", online.luchik.helm.compatiblePhotoName("portrait.HEIC"))
        assertEquals("family.photo.jpg", online.luchik.helm.compatiblePhotoName("family.photo.heif"))
        for (name in listOf("diagram.png", "motion.gif", "photo.jpeg", "report.pdf", "README")) {
            assertEquals(name, online.luchik.helm.compatiblePhotoName(name))
        }
    }

    @Test fun genericFileIsVisibleTextNotAnInventedFileVariant() {
        for (name in listOf("report.pdf", "mesh.glb", "clip.mp4", "audio.mp3", "data.zip")) {
            val path = "/host/uploads/$name"
            val input = attachmentInput(PendingAttachment("1", name, 10, false, path))
            assertEquals("text", input.str("type"))
            assertTrue(input.str("text")!!.contains("[$name]($path)"))
            assertTrue(input.str("text")!!.contains("Native model support for this file type is not implied"))
            assertEquals(listOf(path), extractArtifactPathsFromText(input.str("text")!!))
        }
    }

    @Test fun imageInputRetainsTheActualUploadPath() {
        val input = attachmentInput(PendingAttachment("1", "photo.png", 10, true, "/host/uploads/uuid.png"))
        assertEquals("localImage", input.str("type"))
        assertEquals("/host/uploads/uuid.png", input.str("path"))
        assertNull(input["text"])
    }

    @Test fun uploadLimitsMatchServerAndRejectEmptyFiles() {
        assertNotNull(attachmentSizeError("empty", 0))
        assertNull(attachmentSizeError("exact", MAX_ATTACHMENT_BYTES.toLong()))
        assertNotNull(attachmentSizeError("large", MAX_ATTACHMENT_BYTES.toLong() + 1))
    }

    @Test fun unreadyAttachmentCannotBeSerialized() {
        assertFailsWith<IllegalArgumentException> {
            attachmentInput(PendingAttachment("1", "pending.pdf", 10, false))
        }
    }

    @Test fun blockedSendsPreserveAttachmentsAndNeverCreateALocalTurn() {
        val http = HttpClient(OkHttp)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            // Port 1 must never be reached: every case below is rejected locally.
            val session = HelmSession(HelmClient(http, "http://127.0.0.1:1", "test"), scope)
            var error: String? = null
            val pending = PendingAttachment("1", "report.pdf", 10, false)
            session.pendingAttachments += pending
            // Tapped before the upload landed: held and sent once it does, not refused.
            session.send("inspect", onError = { error = it })
            assertNull(error)
            assertTrue(session.sendHeld)
            assertEquals("Sending as soon as the upload finishes.", session.chat.notice?.message)
            assertEquals(listOf(pending), session.pendingAttachments.toList())
            session.pendingAttachments[0] = pending.copy(path = "/host/report.pdf")
            session.chat.threadId = "claude-test"
            // A live session with NO addressable terminal: text would queue, files cannot
            // (2026-09-20: with a validated terminal they ride along as "Attached image" lines).
            session.chat.readOnly = true
            session.send("inspect", onError = { error = it })
            assertTrue(error!!.contains("terminal is away"), error)
            session.chat.readOnly = false
            session.chat.running = true
            session.send("inspect", onError = { error = it })
            // A turn cannot take files mid-run: held until the run ends.
            assertEquals("Sending when this run finishes.", session.chat.notice?.message)
            assertEquals(1, session.pendingAttachments.size)
            assertTrue(session.chat.items.isEmpty())
            session.removeAttachment("1")
            assertTrue(session.pendingAttachments.isEmpty())
        } finally {
            scope.cancel()
            http.close()
        }
    }
}
