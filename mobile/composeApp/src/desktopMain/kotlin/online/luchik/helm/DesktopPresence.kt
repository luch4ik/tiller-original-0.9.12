package online.luchik.helm

import java.awt.AWTEvent
import java.awt.Toolkit
import java.awt.event.WindowEvent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Whether the owner is at the desktop app, for the helm's notifications ([OwnerPresence]): one of
 * its windows has focus and took input within [IDLE_MS]. Its event stream stays open all day, so
 * "connected" said nothing about anybody looking — a turn finishing while the laptop sat unattended
 * never reached the phone (2026-10-24 audit). Re-judged on every focus change and every 30 s, which
 * is when an idle window stops counting.
 */
internal object DesktopPresence {
    /** No key, click, scroll or pointer move in this app's windows for this long: nobody is at them. */
    const val IDLE_MS = 5 * 60_000L

    @Volatile private var lastInput = System.currentTimeMillis()
    @Volatile private var awtFocused = true
    private var installed = false
    private val changed = Channel<Unit>(Channel.CONFLATED)

    /** Input and window focus, for every window this process shows (the helm window and Ask). */
    private fun install() {
        if (installed) return
        installed = true
        Toolkit.getDefaultToolkit().addAWTEventListener({ event ->
            when (event.id) {
                WindowEvent.WINDOW_GAINED_FOCUS -> { awtFocused = true; changed.trySend(Unit) }
                WindowEvent.WINDOW_LOST_FOCUS -> { awtFocused = false; changed.trySend(Unit) }
                else -> {
                    val now = System.currentTimeMillis()
                    val wasIdle = now - lastInput >= IDLE_MS
                    lastInput = now
                    if (wasIdle) changed.trySend(Unit)
                }
            }
        }, AWTEvent.KEY_EVENT_MASK or AWTEvent.MOUSE_EVENT_MASK or AWTEvent.MOUSE_MOTION_EVENT_MASK or
            AWTEvent.MOUSE_WHEEL_EVENT_MASK or AWTEvent.WINDOW_FOCUS_EVENT_MASK)
    }

    suspend fun run() = coroutineScope {
        install()
        // Under Hyprland the compositor's word on focus is the reliable one (the approval toasts
        // use it too); elsewhere AWT's.
        if (DesktopBridge.available) launch {
            runCatching { DesktopBridge.activeWindowFlow().collect { changed.trySend(Unit) } }
        }
        while (true) {
            val focused = if (DesktopBridge.available) withContext(Dispatchers.IO) { DesktopBridge.selfFocused() } else awtFocused
            OwnerPresence.watching.value = focused && System.currentTimeMillis() - lastInput < IDLE_MS
            withTimeoutOrNull(30_000) { changed.receive() }
        }
    }
}
