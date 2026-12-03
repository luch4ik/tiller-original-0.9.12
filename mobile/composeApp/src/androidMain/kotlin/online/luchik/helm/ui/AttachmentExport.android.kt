package online.luchik.helm.ui

import android.content.ClipData
import android.content.Intent
import android.webkit.MimeTypeMap
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.FileProvider
import java.io.File
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
actual fun rememberAttachmentExporter(): AttachmentExporter {
    val context = LocalContext.current
    return remember(context) {
        AttachmentExporter { bytes, fileName ->
            val file = withContext(Dispatchers.IO) {
                val root = File(context.cacheDir, "attachments").apply { mkdirs() }
                root.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 86_400_000 }?.forEach { it.deleteRecursively() }
                val directory = File(root, UUID.randomUUID().toString()).apply { mkdirs() }
                File(directory, safeAttachmentName(fileName)).apply { writeBytes(bytes) }
            }
            try {
                withContext(Dispatchers.Main) {
                    val uri = FileProvider.getUriForFile(context, "${context.packageName}.camera", file)
                    val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
                    val intent = Intent(Intent.ACTION_SEND).apply {
                        type = mime
                        putExtra(Intent.EXTRA_STREAM, uri)
                        clipData = ClipData.newUri(context.contentResolver, file.name, uri)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                    context.startActivity(Intent.createChooser(intent, "Share or save attachment"))
                }
                true
            } catch (error: Exception) {
                withContext(Dispatchers.IO) { file.parentFile?.deleteRecursively() }
                throw error
            }
        }
    }
}
