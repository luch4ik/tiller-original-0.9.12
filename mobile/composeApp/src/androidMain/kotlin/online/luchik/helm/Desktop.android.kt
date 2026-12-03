package online.luchik.helm

import androidx.compose.ui.Modifier
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow

/** Phones have no compositor to talk to; every feature reads as absent. */
actual object DesktopBridge {
    actual val available: Boolean = false
    actual fun focusWindow(address: String): Boolean = false
    actual fun activeWindow(): DesktopWindow? = null
    actual fun activeWindowFlow(): Flow<DesktopWindow> = emptyFlow()
    actual fun selfFocused(): Boolean = true
    actual fun notify(
        key: String,
        summary: String,
        body: String,
        actions: List<Pair<String, String>>,
        critical: Boolean,
        onAction: (String?) -> Unit,
    ) {}
    actual fun dismissNotification(key: String) {}
    actual fun clipboardAttachments(): FilePickResult? = null
    actual fun openPath(path: String) {}
}

actual fun Modifier.attachmentDropTarget(onHover: (Boolean) -> Unit, onDrop: (FilePickResult) -> Unit): Modifier = this
