package online.luchik.helm

import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draganddrop.DragAndDropEvent
import androidx.compose.ui.draganddrop.DragAndDropTarget
import androidx.compose.ui.draganddrop.awtTransferable
import androidx.compose.foundation.draganddrop.dragAndDropTarget
import java.awt.Toolkit
import java.awt.datatransfer.DataFlavor
import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.io.File
import javax.imageio.ImageIO
import kotlinx.coroutines.flow.Flow

actual object DesktopBridge {
    actual val available: Boolean get() = Hyprland.available

    actual fun focusWindow(address: String): Boolean = Hyprland.focusWindow(address)

    actual fun activeWindow(): DesktopWindow? = Hyprland.activeWindow()

    actual fun activeWindowFlow(): Flow<DesktopWindow> = Hyprland.activeWindowFlow()

    actual fun selfFocused(): Boolean {
        val active = Hyprland.activeWindow() ?: return true
        return active.pid == ProcessHandle.current().pid()
    }

    actual fun notify(
        key: String,
        summary: String,
        body: String,
        actions: List<Pair<String, String>>,
        critical: Boolean,
        onAction: (String?) -> Unit,
    ) = Notify.send(key, summary, body, actions, critical, onAction)

    actual fun dismissNotification(key: String) = Notify.dismiss(key)

    actual fun clipboardAttachments(): FilePickResult? = runCatching {
        val clipboard = Toolkit.getDefaultToolkit().systemClipboard
        val contents = clipboard.getContents(null) ?: return null
        when {
            contents.isDataFlavorSupported(DataFlavor.javaFileListFlavor) -> {
                @Suppress("UNCHECKED_CAST")
                val files = contents.getTransferData(DataFlavor.javaFileListFlavor) as List<File>
                readFiles(files)
            }
            contents.isDataFlavorSupported(DataFlavor.imageFlavor) -> {
                val image = contents.getTransferData(DataFlavor.imageFlavor) as java.awt.Image
                val buffered = BufferedImage(image.getWidth(null), image.getHeight(null), BufferedImage.TYPE_INT_ARGB)
                buffered.createGraphics().apply { drawImage(image, 0, 0, null); dispose() }
                val out = ByteArrayOutputStream()
                ImageIO.write(buffered, "png", out)
                val stamp = java.time.LocalDateTime.now().toString().replace(':', '-').substringBefore('.')
                FilePickResult(listOf(PickedFile("pasted-$stamp.png", out.toByteArray())))
            }
            else -> null
        }
    }.getOrNull()

    /** Shared by paste and drag-and-drop: the same caps the file picker enforces. */
    fun readFiles(files: List<File>): FilePickResult {
        val picked = mutableListOf<PickedFile>()
        val errors = mutableListOf<String>()
        var total = 0
        if (files.size > MAX_ATTACHMENT_COUNT) errors += "Select at most $MAX_ATTACHMENT_COUNT files at once."
        files.take(MAX_ATTACHMENT_COUNT).forEach { file ->
            runCatching {
                if (file.isDirectory) error("${file.name} is a folder.")
                attachmentSizeError(file.name, file.length())?.let { error(it) }
                val budget = minOf(MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BATCH_BYTES - total)
                val bytes = file.inputStream().use { it.readNBytes(budget + 1) }
                check(bytes.size <= budget) { file.name + " exceeds the file or 50 MiB selection limit." }
                total += bytes.size
                picked += PickedFile(file.name, bytes)
            }.onFailure { errors += it.message ?: ("Cannot read " + file.name) }
        }
        return FilePickResult(picked, errors)
    }

    actual fun openPath(path: String) {
        runCatching { ProcessBuilder("xdg-open", path).start() }
    }
}

@OptIn(ExperimentalComposeUiApi::class)
actual fun Modifier.attachmentDropTarget(onHover: (Boolean) -> Unit, onDrop: (FilePickResult) -> Unit): Modifier =
    dragAndDropTarget(
        shouldStartDragAndDrop = { event ->
            runCatching { event.awtTransferable.isDataFlavorSupported(DataFlavor.javaFileListFlavor) }.getOrDefault(false)
        },
        target = object : DragAndDropTarget {
            override fun onEntered(event: DragAndDropEvent) = onHover(true)
            override fun onExited(event: DragAndDropEvent) = onHover(false)
            override fun onEnded(event: DragAndDropEvent) = onHover(false)
            override fun onDrop(event: DragAndDropEvent): Boolean {
                onHover(false)
                val files = runCatching {
                    @Suppress("UNCHECKED_CAST")
                    event.awtTransferable.getTransferData(DataFlavor.javaFileListFlavor) as List<File>
                }.getOrNull() ?: return false
                onDrop(DesktopBridge.readFiles(files))
                return true
            }
        },
    )
