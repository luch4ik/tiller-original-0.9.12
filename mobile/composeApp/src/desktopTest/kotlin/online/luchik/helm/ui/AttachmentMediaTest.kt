package online.luchik.helm.ui

import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import javax.imageio.ImageIO
import kotlinx.coroutines.runBlocking
import kotlin.test.*

class AttachmentMediaTest {
    @Test fun exportedNamesCannotEscapeTheirPrivateDirectory() {
        assertEquals("report final.pdf", safeAttachmentName("../../report final.pdf"))
        assertEquals("file.pdf", safeAttachmentName("C:\\private\\file.pdf"))
        assertEquals("attachment", safeAttachmentName(".."))
        assertEquals("report.pdf", safeAttachmentName("report\u0000\n\u202e.pdf"))
        val long = safeAttachmentName("report".repeat(100) + ".pdf")
        assertEquals(160, long.length)
        assertTrue(long.endsWith(".pdf"))
    }

    @Test fun largeImagesAreDecodedIntoBoundedPreviewBitmaps() = runBlocking {
        val image = BufferedImage(4200, 2400, BufferedImage.TYPE_INT_RGB)
        val output = ByteArrayOutputStream()
        ImageIO.write(image, "png", output)
        image.flush()
        val preview = assertNotNull(decodeAttachmentBitmap(output.toByteArray()))
        assertTrue(preview.width <= 2048 && preview.height <= 2048)
        val thumbnail = assertNotNull(decodeAttachmentBitmap(output.toByteArray(), 1024))
        assertTrue(thumbnail.width <= 1024 && thumbnail.height <= 1024)
        assertNull(decodeAttachmentBitmap(byteArrayOf(1, 2, 3)))
    }

    @Test fun svgAttachmentsStayReadableWithoutAnUnsupportedRasterDecode() {
        assertEquals(ArtifactKind.Text, artifactSpec("/tmp/drawing.svg").kind)
    }
}
