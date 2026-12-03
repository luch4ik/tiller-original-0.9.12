package online.luchik.helm.ui

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.unit.Density
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import online.luchik.helm.net.HelmClient

/**
 * The zoom viewer must show the sharp picture: rows decode to 1024 px, and
 * the 0.9.11 viewer reused that cached row decode whenever it existed (it
 * always does after a tap), so pinching only magnified blur.
 */
class MediaZoomLoadTest {
    private val photo = "/home/owner/Pictures/photo.png"

    /** The viewer on the car host (an in-window layer, so the test scene holds it). */
    private fun viewerScene(client: HelmClient, preview: ImageBitmap) =
        ImageComposeScene(400, 400, Density(1f)) {
            CompositionLocalProvider(LocalSheetHost provides SheetHost.Car) {
                MediaZoomViewer(client, photo, preview) {}
            }
        }

    @Test fun `a row decode at its bound gives way to the sharp file`() {
        MediaHelm(mapOf(photo to png(2 * ROW_DECODE_MAX, ROW_DECODE_MAX, GREEN))).use { helm ->
            val scene = viewerScene(helm.client, imageBitmap(ROW_DECODE_MAX, ROW_DECODE_MAX / 2, RED))
            try {
                val shot = scene.renderUntil { it.getColor(200, 200).isNear(GREEN) }
                assertTrue(shot.getColor(200, 200).isNear(GREEN), "the zoom shows the full-resolution decode")
                assertEquals(listOf(photo), helm.requested.toList())
            } finally {
                scene.close()
            }
        }
    }

    @Test fun `a row decode below its bound is the whole picture already`() {
        MediaHelm(mapOf(photo to png(300, 150, GREEN))).use { helm ->
            val scene = viewerScene(helm.client, imageBitmap(300, 150, RED))
            try {
                val shot = scene.renderUntil(timeoutMs = 800) { false }
                assertTrue(shot.getColor(200, 200).isNear(RED), "the preview stays")
                assertEquals(emptyList(), helm.requested.toList())
            } finally {
                scene.close()
            }
        }
    }
}
