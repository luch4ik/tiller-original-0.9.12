package online.luchik.helm

import kotlinx.coroutines.flow.MutableStateFlow

/**
 * Whether the owner is at this client right now, for a client whose event stream stays open while
 * nobody looks at it: the desktop app (its window focused and used lately — DesktopPresence).
 *
 * The helm notifies a turn's end only while nobody is watching, and any open stream used to count
 * as watching: the desktop app idling on an unattended laptop silenced every turn notification on
 * the phone (2026-10-24 audit). A client that sets this names itself on the stream and reports each
 * change (server `presence.ts`).
 *
 * Null — the default, and what Android and iOS keep — means this client does not say: its stream
 * counts as the owner watching while it is open, and a phone holds it open only in the foreground
 * (the installed 0.9.4 app relies on exactly that).
 */
object OwnerPresence {
    val watching = MutableStateFlow<Boolean?>(null)
}
