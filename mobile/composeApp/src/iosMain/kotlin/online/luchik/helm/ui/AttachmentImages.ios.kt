@file:OptIn(kotlinx.cinterop.ExperimentalForeignApi::class, kotlinx.cinterop.BetaInteropApi::class)

package online.luchik.helm.ui

import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.cinterop.*
import org.jetbrains.compose.resources.decodeToImageBitmap
import platform.CoreFoundation.*
import platform.CoreGraphics.CGImageRelease
import platform.ImageIO.*
import platform.UIKit.UIImage
import platform.UIKit.UIImagePNGRepresentation

internal actual fun boundedAttachmentBitmap(bytes: ByteArray, maxDimension: Int): ImageBitmap = memScoped {
    require(bytes.isNotEmpty() && maxDimension in 64..4096)
    val data = bytes.usePinned { CFDataCreate(kCFAllocatorDefault, it.addressOf(0).reinterpret(), bytes.size.toLong()) }
        ?: error("Invalid image data")
    try {
        val source = CGImageSourceCreateWithData(data, null) ?: error("Unsupported image")
        try {
            val options = CFDictionaryCreateMutable(kCFAllocatorDefault, 0, kCFTypeDictionaryKeyCallBacks.ptr, kCFTypeDictionaryValueCallBacks.ptr)
                ?: error("Could not prepare image preview")
            try {
                CFDictionarySetValue(options, kCGImageSourceCreateThumbnailFromImageAlways, kCFBooleanTrue)
                CFDictionarySetValue(options, kCGImageSourceCreateThumbnailWithTransform, kCFBooleanTrue)
                CFDictionarySetValue(options, kCGImageSourceShouldCacheImmediately, kCFBooleanTrue)
                val maximum = alloc<IntVar>().apply { value = maxDimension }
                val number = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, maximum.ptr) ?: error("Invalid preview size")
                try { CFDictionarySetValue(options, kCGImageSourceThumbnailMaxPixelSize, number) }
                finally { CFRelease(number) }
                val thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0u, options) ?: error("Image thumbnail unavailable")
                try {
                    val encoded = UIImagePNGRepresentation(UIImage.imageWithCGImage(thumbnail)) ?: error("Image preview unavailable")
                    encoded.bytes?.reinterpret<ByteVar>()?.readBytes(encoded.length.toInt())?.decodeToImageBitmap()
                        ?: error("Image preview unavailable")
                } finally { CGImageRelease(thumbnail) }
            } finally { CFRelease(options) }
        } finally { CFRelease(source) }
    } finally { CFRelease(data) }
}
