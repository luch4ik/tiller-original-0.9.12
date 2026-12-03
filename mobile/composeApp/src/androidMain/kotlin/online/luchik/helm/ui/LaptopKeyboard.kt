package online.luchik.helm.ui

import android.webkit.WebView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.text.TextAutoSize
import online.luchik.helm.state.nowMs

/**
 * Termux-shaped keyboard for the laptop's live screen, drawn by the app
 * instead of the host IME: the car keyboard has no Esc/Tab/modifiers and
 * overlays the projected surface. Keys go straight into the helm's screen
 * page as X keysyms (`window.tillerKey` in screen/main.ts), the same path a
 * physical keyboard takes through noVNC.
 *
 * Ctrl/Alt/Shift/Super are sticky one-shot: tap a modifier, then the key it
 * must modify; it releases after that key. Double-tapping a modifier locks it
 * on (Termux behaviour) until tapped again. How a tap becomes keysyms — and
 * why shifted keys hold Shift_L — is in LaptopKeys.kt.
 */
@Composable
internal fun LaptopKeyboard(web: WebView?, modifier: Modifier = Modifier) {
    var symbols by remember { mutableStateOf(false) }
    val ctrl = remember { StickyModifier() }
    val alt = remember { StickyModifier() }
    val shift = remember { StickyModifier() }
    val superKey = remember { StickyModifier() }

    fun play(strokes: (ArmedMods) -> List<KeyStroke>) {
        val mods = ArmedMods(ctrl = ctrl.on, alt = alt.on, shift = shift.on, superKey = superKey.on)
        web?.evaluateJavascript(tillerKeyScript(strokes(mods)), null)
        ctrl.consume(); alt.consume(); shift.consume(); superKey.consume()
    }

    fun send(sym: Int) = play { namedKeyStrokes(sym, it) }

    fun character(ch: Char) = play { characterKeyStrokes(ch, it) }

    Column(
        modifier.fillMaxWidth().background(Palette.Surface).padding(horizontal = 6.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            KeyCap("esc", 1.1f) { send(XK_Escape) }
            KeyCap("ctrl", 1.1f, active = ctrl.on, locked = ctrl.locked) { ctrl.tap(nowMs()) }
            KeyCap("alt", 0.9f, active = alt.on, locked = alt.locked) { alt.tap(nowMs()) }
            KeyCap("shift", 1.2f, active = shift.on, locked = shift.locked) { shift.tap(nowMs()) }
            // The owner's word for Super is "mod" (Hyprland's mainMod); the key still sends Super_L.
            KeyCap("mod", 1f, active = superKey.on, locked = superKey.locked) { superKey.tap(nowMs()) }
            KeyCap("tab", 0.9f) { send(XK_Tab) }
            KeyCap("←", 0.8f) { send(XK_Left) }
            KeyCap("↑", 0.8f) { send(XK_Up) }
            KeyCap("↓", 0.8f) { send(XK_Down) }
            KeyCap("→", 0.8f) { send(XK_Right) }
            KeyCap("⌫", 1.1f) { send(XK_BackSpace) }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            KeyCap("home", 1.1f) { send(XK_Home) }
            KeyCap("end", 1f) { send(XK_End) }
            KeyCap("pgup", 1.1f) { send(XK_Page_Up) }
            KeyCap("pgdn", 1.1f) { send(XK_Page_Down) }
            KeyCap("del", 0.9f) { send(XK_Delete) }
            KeyCap("|", 0.8f) { character('|') }
            KeyCap("~", 0.8f) { character('~') }
            KeyCap("-", 0.8f) { character('-') }
            KeyCap("/", 0.8f) { character('/') }
            KeyCap("\\", 0.8f) { character('\\') }
        }
        if (!symbols) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                "1234567890".forEach { KeyCap(it.toString()) { character(it) } }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                "qwertyuiop".forEach { KeyCap(it.toString()) { character(it) } }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                "asdfghjkl'".forEach { KeyCap(it.toString()) { character(it) } }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                "zxcvbnm,./".forEach { KeyCap(it.toString()) { character(it) } }
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                "`~!@#$%^&*".forEach { KeyCap(it.toString()) { character(it) } }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                "-_=+[]{}|\\".forEach { KeyCap(it.toString()) { character(it) } }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                ";:'\",.<>/?".forEach { KeyCap(it.toString()) { character(it) } }
            }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            KeyCap(if (symbols) "abc" else "?123", 1.3f) { symbols = !symbols }
            KeyCap("space", 4f) { send(' '.code) }
            KeyCap("enter", 1.5f) { send(XK_Return) }
            KeyCap("⌫", 1.2f) { send(XK_BackSpace) }
        }
    }
}

@Composable
private fun RowScope.KeyCap(
    label: String,
    weight: Float = 1f,
    active: Boolean = false,
    locked: Boolean = false,
    onClick: () -> Unit,
) {
    Box(
        Modifier.weight(weight)
            .heightIn(min = 36.dp)
            .background(
                when {
                    locked -> Palette.Accent
                    active -> Palette.Accent.copy(alpha = 0.28f)
                    else -> Palette.Raised
                },
                RoundedCornerShape(7.dp),
            )
            .pressable(scaleTo = 0.94f, haptic = false) { onClick() }
            .semantics {
                contentDescription = if (locked) "$label locked" else label
            },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            color = when {
                locked -> Palette.Canvas
                active -> Palette.Accent
                else -> Palette.Text
            },
            fontFamily = Fonts.mono(),
            // Eleven keys share the top row: on a 360 dp phone "shift" and "ctrl" were clipped at
            // 13 sp. The label steps down to fit its key instead (never below 9 sp).
            fontSize = 13.sp,
            maxLines = 1,
            softWrap = false,
            autoSize = TextAutoSize.StepBased(minFontSize = 9.sp, maxFontSize = 13.sp, stepSize = 0.5.sp),
        )
    }
}
