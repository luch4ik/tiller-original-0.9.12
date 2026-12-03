@file:OptIn(kotlinx.cinterop.ExperimentalForeignApi::class, kotlinx.cinterop.BetaInteropApi::class)

package online.luchik.helm.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.useContents
import kotlinx.cinterop.usePinned
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import platform.CoreGraphics.CGRectMake
import platform.Foundation.NSData
import platform.Foundation.NSFileManager
import platform.Foundation.NSTemporaryDirectory
import platform.Foundation.NSURL
import platform.Foundation.NSUUID
import platform.Foundation.create
import platform.Foundation.writeToURL
import platform.UIKit.*

@Composable
actual fun rememberAttachmentExporter(): AttachmentExporter = remember {
    AttachmentExporter { bytes, fileName ->
        val directory = NSURL.fileURLWithPath(NSTemporaryDirectory() + "tiller-attachment-${NSUUID().UUIDString}")
        val url = NSURL.fileURLWithPath(directory.path + "/" + safeAttachmentName(fileName))
        try {
            withContext(Dispatchers.Default) {
                check(NSFileManager.defaultManager.createDirectoryAtURL(directory, true, null, null)) { "Could not prepare attachment export" }
                val data = bytes.usePinned { NSData.create(bytes = if (bytes.isEmpty()) null else it.addressOf(0), length = bytes.size.toULong()) }
                check(data.writeToURL(url, atomically = true)) { "Could not write attachment export" }
            }
            withContext(Dispatchers.Main) {
                var controller = UIApplication.sharedApplication.keyWindow?.rootViewController
                while (controller?.presentedViewController != null) controller = controller.presentedViewController
                val presenter = controller ?: error("No view is available to share this attachment")
                val activity = UIActivityViewController(activityItems = listOf(url), applicationActivities = null)
                activity.completionWithItemsHandler = { _, _, _, _ ->
                    NSFileManager.defaultManager.removeItemAtURL(directory, null)
                }
                activity.popoverPresentationController?.let { popover ->
                    popover.sourceView = presenter.view
                    popover.sourceRect = presenter.view.bounds.useContents { CGRectMake(size.width / 2, size.height / 2, 1.0, 1.0) }
                }
                presenter.presentViewController(activity, animated = true, completion = null)
            }
            true
        } catch (error: Exception) {
            NSFileManager.defaultManager.removeItemAtURL(directory, null)
            throw error
        }
    }
}
