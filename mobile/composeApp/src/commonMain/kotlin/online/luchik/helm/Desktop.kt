package online.luchik.helm

import androidx.compose.ui.Modifier
import kotlinx.coroutines.flow.Flow

/** One compositor window, as the desktop shell sees it. */
data class DesktopWindow(val address: String, val title: String, val appClass: String, val pid: Long)

/**
 * The laptop's compositor and notification daemon, reachable only from the
 * desktop client. Every other platform answers `available = false` and the
 * calling code treats the feature as absent — never as failed.
 */
expect object DesktopBridge {
    val available: Boolean

    /** Raise the window with this compositor address. False when it is gone. */
    fun focusWindow(address: String): Boolean

    fun activeWindow(): DesktopWindow?

    /** Cold flow of focus changes; each emission is the newly focused window. */
    fun activeWindowFlow(): Flow<DesktopWindow>

    /** True while one of this process's own windows has keyboard focus. */
    fun selfFocused(): Boolean

    /**
     * Desktop notification. `actions` are (key, label) pairs rendered as
     * buttons by the shell; `onAction` receives the chosen key, or null when
     * the card was dismissed or expired. Same `key` replaces the earlier card.
     */
    fun notify(
        key: String,
        summary: String,
        body: String,
        actions: List<Pair<String, String>> = emptyList(),
        critical: Boolean = false,
        onAction: (String?) -> Unit = {},
    )

    fun dismissNotification(key: String)

    /** Files or a bitmap currently on the clipboard, as attachments; null when none. */
    fun clipboardAttachments(): FilePickResult?

    /** Open a path with the desktop's default handler. */
    fun openPath(path: String)
}

/**
 * Files dragged from the desktop onto the composer. `onHover` reports the
 * drag entering/leaving so the composer can show its wash; `onDrop` gets the
 * same capped result the file picker produces. Identity on platforms without
 * window drag-and-drop.
 */
expect fun Modifier.attachmentDropTarget(onHover: (Boolean) -> Unit, onDrop: (FilePickResult) -> Unit): Modifier
