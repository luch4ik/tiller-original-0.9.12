package online.luchik.helm.ui

import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.toComposeImageBitmap
import java.io.ByteArrayOutputStream
import javax.imageio.ImageIO
import javax.imageio.stream.MemoryCacheImageInputStream
import org.jetbrains.compose.resources.decodeToImageBitmap
import org.jetbrains.skia.Bitmap
import org.jetbrains.skia.Codec
import org.jetbrains.skia.Data
import org.jetbrains.skia.Image
import org.jetbrains.skia.ImageInfo
import kotlin.math.ceil
import kotlin.math.max

internal actual fun boundedAttachmentBitmap(bytes: ByteArray, maxDimension: Int): ImageBitmap {
    require(maxDimension in 64..4096)
    MemoryCacheImageInputStream(bytes.inputStream()).use { input ->
        val readers = ImageIO.getImageReaders(input)
        if (readers.hasNext()) {
            val reader = readers.next()
            try {
                reader.input = input
                val sample = max(1, ceil(max(reader.getWidth(0), reader.getHeight(0)).toDouble() / maxDimension).toInt())
                val options = reader.defaultReadParam.apply { setSourceSubsampling(sample, sample, 0, 0) }
                val image = reader.read(0, options)
                try {
                    val output = ByteArrayOutputStream()
                    check(ImageIO.write(image, "png", output))
                    return output.toByteArray().decodeToImageBitmap()
                } finally { image.flush() }
            } finally { reader.dispose() }
        }
    }
    Data.makeFromBytes(bytes).use { data ->
        Codec.makeFromData(data).use { codec ->
            val factor = minOf(1.0, maxDimension.toDouble() / max(codec.width, codec.height))
            Bitmap().use { bitmap ->
                check(bitmap.allocPixels(ImageInfo.makeN32Premul(max(1, (codec.width * factor).toInt()), max(1, (codec.height * factor).toInt()))))
                codec.readPixels(bitmap)
                return Image.makeFromBitmap(bitmap).toComposeImageBitmap()
            }
        }
    }
}
