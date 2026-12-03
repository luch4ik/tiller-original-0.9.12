package online.luchik.helm.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * What one tap on the app's laptop keyboard sends: X keysym presses and
 * releases for the screen page's `window.tillerKey` (screen/main.ts). noVNC
 * forwards them as RFB KeyEvents with no scancode, so wayvnc resolves each
 * keysym to a key and shift level of its own us keymap (wayvnc 0.10.1,
 * src/keyboard.c keyboard_feed). When a keysym is not on the level the held
 * modifiers select, wayvnc presses that key with only the level's modifiers
 * and drops Ctrl, Alt and Super for that event. Hence:
 *
 * - a character on the shifted level (A, !, |, ~ …) goes out with Shift_L
 *   held, which keeps every other held modifier: Ctrl+Shift+C, Super+Shift+1;
 *   a character on the base level never does (wayvnc would then drop all
 *   modifiers to reach the base level);
 * - Shift+Tab is ISO_Left_Tab, the Tab key's shifted level, with Shift_L
 *   held: Tab with Shift_L held arrives as a bare Tab;
 * - the other named keys have one level (arrows, Home/End, PgUp/PgDn,
 *   Delete, Return, Escape, space) or the same symbol on both (BackSpace),
 *   so a held Shift_L simply rides along.
 *
 * Checked against the installed wayvnc 0.10.1 under a headless sway on
 * 2026-11-28: the previous encoding delivered Shift+Tab as Tab, Ctrl+Shift+C
 * as Shift+C and Super+Shift+1 as Shift+1.
 */
internal const val XK_BackSpace = 0xff08
internal const val XK_Tab = 0xff09
internal const val XK_Return = 0xff0d
internal const val XK_Escape = 0xff1b
internal const val XK_Home = 0xff50
internal const val XK_Left = 0xff51
internal const val XK_Up = 0xff52
internal const val XK_Right = 0xff53
internal const val XK_Down = 0xff54
internal const val XK_Page_Up = 0xff55
internal const val XK_Page_Down = 0xff56
internal const val XK_End = 0xff57
internal const val XK_Delete = 0xffff
internal const val XK_ISO_Left_Tab = 0xfe20
internal const val XK_Shift_L = 0xffe1
internal const val XK_Control_L = 0xffe3
internal const val XK_Alt_L = 0xffe9
internal const val XK_Super_L = 0xffeb

/** The us layout's shifted twin of a base-level character; anything else is returned as is. */
internal fun shiftedChar(ch: Char): Char = when (ch) {
    in 'a'..'z' -> ch.uppercaseChar()
    in '0'..'9' -> ")!@#$%^&*("[ch - '0']
    '`' -> '~'
    '-' -> '_'
    '=' -> '+'
    '[' -> '{'
    ']' -> '}'
    '\\' -> '|'
    ';' -> ':'
    '\'' -> '"'
    ',' -> '<'
    '.' -> '>'
    '/' -> '?'
    else -> ch
}

private const val US_SHIFTED_SYMBOLS = "~!@#$%^&*()_+{}|:\"<>?"

/** Whether the us layout types [ch] on the shifted level of its key. */
internal fun onShiftedLevel(ch: Char): Boolean = ch in 'A'..'Z' || ch in US_SHIFTED_SYMBOLS

/** The modifiers armed on the keyboard when a key is tapped. */
internal data class ArmedMods(
    val ctrl: Boolean = false,
    val alt: Boolean = false,
    val shift: Boolean = false,
    val superKey: Boolean = false,
)

/** One key event for `window.tillerKey(keysym, down)`. */
internal data class KeyStroke(val keysym: Int, val down: Boolean)

private fun wrapped(keysym: Int, mods: ArmedMods, holdShift: Boolean): List<KeyStroke> {
    val held = buildList {
        if (mods.ctrl) add(XK_Control_L)
        if (mods.alt) add(XK_Alt_L)
        if (mods.superKey) add(XK_Super_L)
        if (holdShift) add(XK_Shift_L)
    }
    return held.map { KeyStroke(it, true) } +
        KeyStroke(keysym, true) + KeyStroke(keysym, false) +
        held.asReversed().map { KeyStroke(it, false) }
}

/** A named (non-character) key: Escape, Tab, arrows, Return, space… */
internal fun namedKeyStrokes(keysym: Int, mods: ArmedMods): List<KeyStroke> {
    val sym = if (mods.shift && keysym == XK_Tab) XK_ISO_Left_Tab else keysym
    return wrapped(sym, mods, holdShift = mods.shift)
}

/** A character key; an armed Shift types its shifted twin. */
internal fun characterKeyStrokes(ch: Char, mods: ArmedMods): List<KeyStroke> {
    val typed = if (mods.shift) shiftedChar(ch) else ch
    return wrapped(typed.code, mods, holdShift = onShiftedLevel(typed))
}

/** The page script that plays [strokes]; a page without `tillerKey` ignores it. */
internal fun tillerKeyScript(strokes: List<KeyStroke>): String = buildString {
    append("(function(){var k=window.tillerKey;if(!k)return;try{")
    strokes.forEach { append("k(${it.keysym},${it.down});") }
    append("}catch(e){}})()")
}

/**
 * One sticky modifier key: a tap arms it for the next key, a second tap
 * within [LOCK_WINDOW_MS] locks it on (Termux behaviour) until tapped again.
 */
internal class StickyModifier {
    var on by mutableStateOf(false)
        private set
    var locked by mutableStateOf(false)
        private set
    private var lastTap = Long.MIN_VALUE / 2

    fun tap(nowMs: Long) {
        when {
            locked -> { locked = false; on = false }
            on && nowMs - lastTap < LOCK_WINDOW_MS -> locked = true
            else -> on = !on
        }
        lastTap = nowMs
    }

    /** A key used the modifier: an armed one releases, a locked one stays. */
    fun consume() {
        if (!locked) on = false
    }

    companion object {
        const val LOCK_WINDOW_MS = 320L
    }
}
