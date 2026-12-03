package online.luchik.helm.ui

/**
 * Keyboard intents raised by the desktop window and answered by whichever
 * Helm() is mounted. One handler at a time; the newest mount wins.
 */
sealed interface ShortcutAction {
    data object NewThread : ShortcutAction
    data object ToggleRail : ShortcutAction
    data object TogglePane : ShortcutAction
    data object Palette : ShortcutAction
    data object Search : ShortcutAction
    data object Stop : ShortcutAction
    data object Escape : ShortcutAction
    data object FocusTerminal : ShortcutAction
    data object ToggleFollow : ShortcutAction
    data object PasteAttachment : ShortcutAction
    data object PrevTurn : ShortcutAction
    data object NextTurn : ShortcutAction
    data object AllowOnce : ShortcutAction
    data object Deny : ShortcutAction
    data object Keys : ShortcutAction
    data class RailIndex(val index: Int) : ShortcutAction
}

object Shortcuts {
    var handler: ((ShortcutAction) -> Boolean)? = null

    /** True when a mounted handler consumed the action. */
    fun fire(action: ShortcutAction): Boolean = handler?.invoke(action) ?: false
}
