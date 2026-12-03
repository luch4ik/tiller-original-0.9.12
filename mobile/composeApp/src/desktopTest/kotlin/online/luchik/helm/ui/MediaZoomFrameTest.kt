package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import kotlin.test.Test
import kotlin.test.assertEquals
import org.jetbrains.skia.Bitmap

/**
 * The media zoom viewer must not open a dialog window on the Android Auto
 * host: the car display rejects every sub-window, and the 0.9.11 viewer was
 * a Dialog on every host, so tapping a photo in the car took the app down.
 */
class MediaZoomFrameTest {
    /** A 400 px scene whose content is a 200 px slot holding the frame; the frame paints red. */
    private fun render(host: SheetHost): Bitmap {
        val scene = ImageComposeScene(400, 400, Density(1f)) {
            CompositionLocalProvider(LocalSheetHost provides host) {
                Box(Modifier.size(200.dp)) {
                    MediaZoomFrame(onClose = {}) { Box(Modifier.fillMaxSize().background(Color.Red)) }
                }
            }
        }
        try {
            return Bitmap.makeFromImage(scene.render())
        } finally {
            scene.close()
        }
    }

    private fun Bitmap.alphaAt(x: Int, y: Int) = getColor(x, y) ushr 24

    @Test fun `the car host draws the viewer inside its own window`() {
        val car = render(SheetHost.Car)
        assertEquals(Color.Red.toArgb(), car.getColor(100, 100))
        // Inline, the viewer stays in the slot Helm gives it (the whole car
        // window in the app); a Dialog is its own window over everything.
        assertEquals(0, car.alphaAt(300, 300))
    }

    @Test fun `phones keep the full-screen dialog window`() {
        val phone = render(SheetHost.Modal)
        assertEquals(Color.Red.toArgb(), phone.getColor(300, 300))
    }
}
