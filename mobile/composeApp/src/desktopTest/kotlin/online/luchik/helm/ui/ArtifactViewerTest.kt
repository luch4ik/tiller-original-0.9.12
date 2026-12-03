package online.luchik.helm.ui

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ArtifactViewerTest {
    @Test
    fun readyImagesAndVideosLoadWithoutExtraTap() {
        assertTrue(autoLoadArtifact(ArtifactKind.Image))
        assertTrue(autoLoadArtifact(ArtifactKind.Video))
        assertFalse(autoLoadArtifact(ArtifactKind.Model3d))
        assertFalse(autoLoadArtifact(ArtifactKind.File))
        assertEquals("Generated media.mp4", artifactSpec("/hermes-media/example.mp4").fileName)
    }
    @Test
    fun infersArtifactKindsAndHonorsGenerationHint() {
        assertEquals(ArtifactKind.Video, artifactSpec("/tmp/render.final.MP4").kind)
        assertEquals(ArtifactKind.Audio, artifactSpec("/tmp/voice.m4a").kind)
        assertEquals(ArtifactKind.Model3d, artifactSpec("/tmp/chair.glb").kind)
        assertEquals(ArtifactKind.Text, artifactSpec("/tmp/report.jsonl").kind)
        assertEquals(ArtifactKind.File, artifactSpec("/tmp/archive.zip").kind)
        assertEquals(ArtifactKind.Video, artifactSpec("/tmp/no-extension", "video").kind)
    }

    @Test
    fun acceptsBinaryGlbMagicAndRejectsMislabeledBytes() {
        val glb = byteArrayOf(
            'g'.code.toByte(), 'l'.code.toByte(), 'T'.code.toByte(), 'F'.code.toByte(),
            2, 0, 0, 0, 12, 0, 0, 0,
        )
        assertTrue(modelSupport(artifactSpec("/tmp/model.glb"), glb).supported)
        assertFalse(modelSupport(artifactSpec("/tmp/model.glb"), "nope".encodeToByteArray()).supported)
    }

    @Test
    fun embeddedGltfIsSupportedButSiblingResourcesAreExplicitlyRejected() {
        val embedded = """{"asset":{"version":"2.0"},"buffers":[{"uri":"data:application/octet-stream;base64,AAAA"}]}"""
        val external = """{"asset":{"version":"2.0"},"buffers":[{"uri":"mesh.bin"}],"images":[{"uri":"albedo.png"}]}"""
        assertTrue(modelSupport(artifactSpec("/tmp/model.gltf"), embedded.encodeToByteArray()).supported)
        val result = modelSupport(artifactSpec("/tmp/model.gltf"), external.encodeToByteArray())
        assertFalse(result.supported)
        assertTrue(result.reason?.contains("2 separate files") == true)
    }

    @Test
    fun extractsOnlyAbsoluteMediaPathsFromProse() {
        // The media route serves media only: a PDF or an .exe named in prose is a
        // path to copy (Markdown.kt), not a preview card that can only answer 415.
        val text = """
            Preview [`clip`](/tmp/demo.mp4), `/tmp/model.glb`, and https://other.test/tracker.png.
            Ignore `/tmp/not-an-artifact.exe` and file:///tmp/report%20final.pdf; keep file:///tmp/My%20Shots/frame.png.
        """.trimIndent()
        assertEquals(
            listOf("/tmp/demo.mp4", "/tmp/model.glb", "/tmp/My Shots/frame.png"),
            extractArtifactPathsFromText(text),
        )
        assertEquals("/tmp/a b.png", normalizeArtifactPath("file:///tmp/a%20b.png"), "a file URL names the decoded path")
        assertTrue(isMediaArtifact("/tiller-inline/" + "a".repeat(40) + "/pasted-image-1.png"))
        assertFalse(isMediaArtifact("/tmp/report.pdf"))
    }

    @Test
    fun structuredExtractionFindsMediaOutputPaths() {
        val payload = buildJsonObject {
            put("path", "/tmp/result.bin")
            put("message", "saved `/tmp/preview.webp`")
            put("url", "https://third.party/file.mp4")
        }
        assertEquals(listOf("/tmp/preview.webp"), extractStructuredArtifactPaths(payload))
        assertEquals(listOf("/tmp/preview.webp"), extractStructuredArtifactPaths(payload, allowUnknown = false))
    }

    @Test
    fun commandsThatSayTheySavedMediaShowIt() {
        assertEquals(listOf("/tmp/inline-lane/shot.png"), commandOutputMedia("Rendering…\nSaved screenshot to /tmp/inline-lane/shot.png\ndone"))
        assertEquals(listOf("/home/example/out/final.mp4"), commandOutputMedia("Output #0, mp4, to '/home/example/out/final.mp4':\n  Stream #0:0"))
        assertEquals(listOf("/tmp/a.webp"), commandOutputMedia("wrote → /tmp/a.webp"))
        assertEquals(emptyList(), commandOutputMedia("/tmp/a.png\n/tmp/b.png\n/tmp/c.png"), "a listing")
        assertEquals(3, commandOutputMedia((0 until 10).joinToString("\n") { "saved /tmp/f$it.png" }).size)
    }

    private fun hermesRef(file: String): String =
        "/hermes-media/" + kotlin.io.encoding.Base64.UrlSafe.encode(file.encodeToByteArray()).trimEnd('=') +
            "." + file.substringAfterLast('.').lowercase()

    @Test
    fun hermesPublishedFilesAndJobFolderMediaBecomeInlineRefsWhileForeignLinksStayLinks() {
        // What the gateway actually said on 2026-09-20: prose, a blank line, a bare URL.
        val clip = "https://hermes.legacy.example.invalid/files/beard-closeups-seedance25.mp4"
        val clipRef = hermesRef("/root/served-files/beard-closeups-seedance25.mp4")
        assertEquals(clipRef, normalizeArtifactPath(clip))
        assertEquals(listOf(clipRef), extractArtifactPathsFromText("Made the 90-second tutorial.\n\n$clip"))
        assertEquals(listOf(clipRef), extractArtifactPathsFromText("[Video]($clipRef)"))
        assertEquals(ArtifactKind.Video, artifactSpec(clipRef).kind)
        assertEquals("Generated media.mp4", artifactSpec(clipRef).fileName)

        val still = "/root/.hermes/work/beard-original-retry/shaded-previews/front-shaded.jpg"
        assertEquals(hermesRef(still), normalizeArtifactPath(still))
        assertEquals(listOf(hermesRef(still)), extractArtifactPathsFromText("Shaded.\n\nMEDIA:$still"))
        assertEquals(ArtifactKind.Audio, artifactSpec(normalizeArtifactPath("/root/.hermes/cache/tts/reply.mp3")!!).kind)
        assertEquals(hermesRef("/root/served-files/voice-over.m4a"), normalizeArtifactPath("https://hermes.legacy.example.invalid/files/voice-over.m4a"))

        // Not media, or not the gateway's files: plain host paths stay plain, foreign URLs are ignored.
        assertEquals("/root/.hermes/work/delivery.json", normalizeArtifactPath("/root/.hermes/work/delivery.json"))
        assertNull(normalizeArtifactPath("https://other.test/files/clip.mp4"))
        assertNull(normalizeArtifactPath("https://hermes.legacy.example.invalid/files/notes.txt"))
        assertEquals(emptyList(), extractArtifactPathsFromText("see $clip?t=3 and https://other.test/files/x.mp4"))
        assertEquals("/root/.hermes/cache/images/clip.mp4", normalizeArtifactPath("/root/.hermes/cache/images/clip.mp4")) // kind and root must agree
    }

    @Test
    fun capsolvGatewayHostMapsLikeTheLapsedLuchikHost() {
        val clipRef = hermesRef("/root/served-files/beard-closeups-seedance25.mp4")
        assertEquals(clipRef, normalizeArtifactPath("https://hermes.example.invalid/files/beard-closeups-seedance25.mp4"))
        assertEquals(listOf(clipRef), extractArtifactPathsFromText("new https://hermes.example.invalid/files/beard-closeups-seedance25.mp4"))
        assertNull(normalizeArtifactPath("https://hermes.example.invalid.evil.test/files/clip.mp4"))
        assertNull(normalizeArtifactPath("https://hermesXexample.invalid/files/clip.mp4"))
    }
}
