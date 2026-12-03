package online.luchik.helm.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import java.io.File
import javax.swing.JFileChooser
import javax.swing.JOptionPane
import javax.swing.SwingUtilities
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume

@Composable
actual fun rememberAttachmentExporter(): AttachmentExporter = remember {
    AttachmentExporter { bytes, fileName ->
        val target = suspendCancellableCoroutine<File?> { continuation ->
            SwingUtilities.invokeLater {
                if (continuation.isActive) {
                    val chooser = JFileChooser().apply { selectedFile = File(safeAttachmentName(fileName)) }
                    val selected = if (chooser.showSaveDialog(null) == JFileChooser.APPROVE_OPTION) chooser.selectedFile else null
                    val approved = selected?.takeIf { !it.exists() || JOptionPane.showConfirmDialog(null, "Replace ${it.name}?", "Save attachment", JOptionPane.YES_NO_OPTION) == JOptionPane.YES_OPTION }
                    if (continuation.isActive) continuation.resume(approved)
                }
            }
        }
        if (target == null) false else {
            withContext(Dispatchers.IO) { target.writeBytes(bytes) }
            true
        }
    }
}
