package online.luchik.helm.ui.fx

import androidx.compose.ui.graphics.toPixelMap
import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * The backdrop is rasterised once into a software bitmap through Compose's own
 * ImageBitmap/Canvas — the path Android and iOS take at the root. Skia raster
 * must run the SkSL and leave opaque deep-blue pixels behind, not a blank.
 */
class BackdropFieldTest {
    @Test
    fun rasterisesAnOpaqueSmokedField() {
        BackdropField.presence = 1f
        val image = BackdropField.rasterise(240, 520, 0.6f, BackdropField.SETTLED)
        assertNotNull(image, "the field did not rasterise through the software canvas (Skiko raster must run SkSL)")
        val px = image.toPixelMap()
        var samples = 0
        var opaque = 0
        var cool = 0
        var lumMin = 1f
        var lumMax = 0f
        for (y in 0 until px.height step 4) for (x in 0 until px.width step 4) {
            val c = px[x, y]
            samples++
            if (c.alpha > 0.99f) opaque++
            if (c.blue >= c.red && c.green >= c.red) cool++
            val l = (c.red + c.green + c.blue) / 3f
            if (l < lumMin) lumMin = l
            if (l > lumMax) lumMax = l
        }
        assertTrue(opaque > samples * 0.98, "field must be opaque ($opaque/$samples)")
        assertTrue(cool > samples * 0.9, "field lost its blue cast")
        assertTrue(lumMax - lumMin > 0.05f, "field is flat — the glow is missing")
        assertTrue(lumMax < 0.45f, "field too bright to sit under text ($lumMax)")
    }
}
