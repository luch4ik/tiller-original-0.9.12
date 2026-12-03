package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * What the laptop actually receives for a tap on the app's keyboard. The
 * model below is wayvnc 0.10.1's keyboard_feed (src/keyboard.c) over the
 * us/pc105 keys the keyboard can reach: a modifier keysym updates the held
 * modifiers; any other keysym is pressed as is when an entry for it sits on
 * the level the held modifiers select, otherwise wayvnc presses its key with
 * only that level's modifiers. Its output is what sway's bindsyms saw from
 * the installed wayvnc on 2026-11-28 (see the first test).
 */
private class WayvncModel {
    private enum class Mod(val label: String) { Ctrl("Ctrl"), Alt("Alt"), Super("Super"), Shift("Shift") }

    private data class Entry(val key: String, val level: Int)

    private val table = mutableMapOf<Int, MutableList<Entry>>()
    private val twoLevel = mutableSetOf<String>()
    private val modifiers = mapOf(XK_Shift_L to Mod.Shift, XK_Control_L to Mod.Ctrl, XK_Alt_L to Mod.Alt, XK_Super_L to Mod.Super)
    private val held = mutableSetOf<Mod>()
    val delivered = mutableListOf<String>()

    private fun key(name: String, vararg levels: Int) {
        if (levels.size > 1) twoLevel += name
        levels.forEachIndexed { level, sym -> table.getOrPut(sym) { mutableListOf() } += Entry(name, level) }
    }

    init {
        key("Tab", XK_Tab, XK_ISO_Left_Tab)
        key("BackSpace", XK_BackSpace, XK_BackSpace)
        listOf(
            "Return" to XK_Return, "Escape" to XK_Escape, "space" to ' '.code, "Left" to XK_Left,
            "Up" to XK_Up, "Right" to XK_Right, "Down" to XK_Down, "Home" to XK_Home, "End" to XK_End,
            "Prior" to XK_Page_Up, "Next" to XK_Page_Down, "Delete" to XK_Delete,
        ).forEach { (name, sym) -> key(name, sym) }
        ('a'..'z').forEach { key(it.toString(), it.code, it.uppercaseChar().code) }
        "1234567890`-=[]\\;',./".zip("!@#$%^&*()~_+{}|:\"<>?").forEach { (base, shifted) ->
            key(base.toString(), base.code, shifted.code)
        }
    }

    private fun describe(key: String, mods: Set<Mod>) =
        (Mod.entries.filter { it in mods }.map { it.label } + key).joinToString("+")

    fun feed(stroke: KeyStroke) {
        modifiers[stroke.keysym]?.let { mod ->
            if (stroke.down) held += mod else held -= mod
            return
        }
        val entries = table[stroke.keysym] ?: error("keysym ${stroke.keysym.toString(16)} is not in the us keymap")
        if (!stroke.down) return
        val match = entries.firstOrNull { it.level == if (it.key in twoLevel && Mod.Shift in held) 1 else 0 }
        delivered += if (match != null) describe(match.key, held)
        else describe(entries.first().key, if (entries.first().level == 1) setOf(Mod.Shift) else emptySet())
    }
}

private fun deliver(strokes: List<KeyStroke>): List<String> = WayvncModel().apply { strokes.forEach(::feed) }.delivered

class LaptopKeysTest {
    @Test fun `the model drops modifiers off the selected level as wayvnc did live`() {
        // The 0.9.11 keyboard's own sequences, and what sway saw for each.
        val tab = listOf(KeyStroke(XK_Shift_L, true), KeyStroke(XK_Tab, true), KeyStroke(XK_Tab, false), KeyStroke(XK_Shift_L, false))
        assertEquals(listOf("Tab"), deliver(tab))
        val ctrlShiftC = listOf(KeyStroke(XK_Control_L, true), KeyStroke('C'.code, true), KeyStroke('C'.code, false), KeyStroke(XK_Control_L, false))
        assertEquals(listOf("Shift+c"), deliver(ctrlShiftC))
        val superShift1 = listOf(KeyStroke(XK_Super_L, true), KeyStroke('!'.code, true), KeyStroke('!'.code, false), KeyStroke(XK_Super_L, false))
        assertEquals(listOf("Shift+1"), deliver(superShift1))
    }

    @Test fun `shift and tab reach the laptop as shift+tab`() {
        assertEquals(listOf("Shift+Tab"), deliver(namedKeyStrokes(XK_Tab, ArmedMods(shift = true))))
        assertEquals(listOf("Ctrl+Shift+Tab"), deliver(namedKeyStrokes(XK_Tab, ArmedMods(ctrl = true, shift = true))))
        assertEquals(listOf("Tab"), deliver(namedKeyStrokes(XK_Tab, ArmedMods())))
    }

    @Test fun `ctrl and super keep shift on a character`() {
        assertEquals(listOf("Ctrl+Shift+c"), deliver(characterKeyStrokes('c', ArmedMods(ctrl = true, shift = true))))
        assertEquals(listOf("Super+Shift+1"), deliver(characterKeyStrokes('1', ArmedMods(superKey = true, shift = true))))
        assertEquals(listOf("Alt+Shift+Tab"), deliver(namedKeyStrokes(XK_Tab, ArmedMods(alt = true, shift = true))))
        // A shifted symbol from the symbols rows needs no armed Shift to keep Ctrl.
        assertEquals(listOf("Ctrl+Shift+1"), deliver(characterKeyStrokes('!', ArmedMods(ctrl = true))))
    }

    @Test fun `super reaches compositor bindings`() {
        assertEquals(listOf("Super+Return"), deliver(namedKeyStrokes(XK_Return, ArmedMods(superKey = true))))
        assertEquals(listOf("Super+1"), deliver(characterKeyStrokes('1', ArmedMods(superKey = true))))
        assertEquals(listOf("Super+q"), deliver(characterKeyStrokes('q', ArmedMods(superKey = true))))
    }

    @Test fun `typing keeps characters and plain combos intact`() {
        assertEquals(listOf("a"), deliver(characterKeyStrokes('a', ArmedMods())))
        assertEquals(listOf("Shift+a"), deliver(characterKeyStrokes('a', ArmedMods(shift = true))))
        assertEquals(listOf("Ctrl+c"), deliver(characterKeyStrokes('c', ArmedMods(ctrl = true))))
        assertEquals(listOf("Shift+1"), deliver(characterKeyStrokes('!', ArmedMods())))
        assertEquals(listOf("Shift+\\"), deliver(characterKeyStrokes('|', ArmedMods(shift = true))))
        assertEquals(listOf("Shift+`"), deliver(characterKeyStrokes('~', ArmedMods())))
        assertEquals(listOf("/"), deliver(characterKeyStrokes('/', ArmedMods())))
    }

    @Test fun `shift rides along on the single-level named keys`() {
        mapOf(
            XK_Left to "Left", XK_Up to "Up", XK_Home to "Home", XK_End to "End", XK_Page_Up to "Prior",
            XK_Page_Down to "Next", XK_Delete to "Delete", XK_Return to "Return", XK_BackSpace to "BackSpace",
            ' '.code to "space", XK_Escape to "Escape",
        ).forEach { (sym, name) ->
            assertEquals(listOf("Shift+$name"), deliver(namedKeyStrokes(sym, ArmedMods(shift = true))), name)
            assertEquals(listOf("Ctrl+Shift+$name"), deliver(namedKeyStrokes(sym, ArmedMods(ctrl = true, shift = true))), name)
        }
    }

    @Test fun `the script presses modifiers outside in and releases them in reverse`() {
        assertEquals(
            "(function(){var k=window.tillerKey;if(!k)return;try{" +
                "k(65507,true);k(65505,true);k(67,true);k(67,false);k(65505,false);k(65507,false);" +
                "}catch(e){}})()",
            tillerKeyScript(characterKeyStrokes('c', ArmedMods(ctrl = true, shift = true))),
        )
        assertEquals(
            "(function(){var k=window.tillerKey;if(!k)return;try{k(65293,true);k(65293,false);}catch(e){}})()",
            tillerKeyScript(namedKeyStrokes(XK_Return, ArmedMods())),
        )
    }

    @Test fun `a modifier is one shot, a quick double tap locks it`() {
        val mod = StickyModifier()
        mod.tap(1_000)
        assertTrue(mod.on); assertFalse(mod.locked)
        mod.consume()
        assertFalse(mod.on)

        mod.tap(2_000); mod.tap(2_200)
        assertTrue(mod.locked)
        mod.consume()
        assertTrue(mod.on, "a locked modifier survives the key it modified")
        mod.tap(9_000)
        assertFalse(mod.on); assertFalse(mod.locked)

        mod.tap(10_000); mod.tap(10_000 + StickyModifier.LOCK_WINDOW_MS)
        assertFalse(mod.on, "a slow second tap disarms instead of locking")
        assertFalse(mod.locked)
    }
}
