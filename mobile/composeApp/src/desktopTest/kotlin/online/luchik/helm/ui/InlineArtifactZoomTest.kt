package online.luchik.helm.ui

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.unit.Density
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * The agent's pictures (screenshots, generated images, tool output) render
 * through InlineArtifact; 0.9.11 made only RemoteImage — the owner's own
 * photos and composer thumbnails — zoomable.
 */
class InlineArtifactZoomTest {
    @Test fun `an agent image opens the zoom viewer with its own decode`() {
        val shotPath = "/home/owner/.cache/screenshot.png"
        MediaHelm(mapOf(shotPath to png(800, 400, GREEN))).use { helm ->
            val zoom = MediaZoomHost()
            val scene = ImageComposeScene(400, 700, Density(1f)) {
                CompositionLocalProvider(LocalMediaZoom provides zoom) {
                    InlineArtifact(client = helm.client, path = shotPath, kindHint = "image")
                }
            }
            try {
                var row = -1
                scene.renderUntil { shot -> row = (0 until 700).firstOrNull { shot.getColor(200, it).isNear(GREEN) } ?: -1; row >= 0 }
                assertTrue(row >= 0, "the inline image rendered")
                val at = Offset(200f, row + 20f)
                scene.sendPointerEvent(PointerEventType.Press, at, type = PointerType.Touch)
                scene.sendPointerEvent(PointerEventType.Release, at, type = PointerType.Touch)
                val request = assertNotNull(zoom.pending, "a tap asks for the zoom viewer")
                assertEquals(shotPath, request.path)
                assertNotNull(request.preview, "the row's decode shows while the sharp one loads")
            } finally {
                scene.close()
            }
        }
    }
}
