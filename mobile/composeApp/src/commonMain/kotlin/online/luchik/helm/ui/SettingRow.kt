package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import online.luchik.helm.ui.fx.auroraBrush

/**
 * The one-line settings row (owner pick 2026-09-20, "monoglow layout"): label left, the current
 * value right in faint — mono when a machine said it — then a chevron for rows that open or cycle
 * something, or a [CompactSwitch]. No second line, no description. ≥ 46 dp tall.
 */
@Composable
internal fun SettingRow(
    label: String,
    value: String? = null,
    /** The value is machine text (model id, time, host, version): JetBrains Mono. */
    mono: Boolean = false,
    disclosure: Boolean = false,
    /** Non-null renders a switch in this state and gives the row switch semantics. */
    switch: Boolean? = null,
    enabled: Boolean = true,
    labelColor: Color = Palette.Text,
    valueColor: Color = Palette.TextFaint,
    onTap: (() -> Unit)? = null,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 46.dp)
            .let { base ->
                if (switch != null) {
                    base.semantics(mergeDescendants = true) {
                        role = Role.Switch
                        stateDescription = if (switch) "On" else "Off"
                    }
                } else base
            }
            // pressable before the paint — see Motion.pressable.
            .let { base -> if (onTap != null && enabled) base.pressable(scaleTo = 0.988f) { onTap() } else base }
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .let { if (enabled) it else it.alpha(0.55f) },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // The label keeps its full width (capped at 230 dp); the value takes whatever is left, right-aligned,
        // and is the one that ellipsizes (desktop captures a10/a31: "Voice m…", "Spoken langua…").
        Text(
            label,
            color = labelColor,
            fontFamily = Fonts.sans(),
            fontSize = 15.sp,
            lineHeight = 20.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 230.dp),
        )
        Box(Modifier.weight(1f).padding(start = 10.dp), contentAlignment = Alignment.CenterEnd) {
            if (!value.isNullOrBlank()) {
                Text(
                    value,
                    color = valueColor,
                    fontFamily = if (mono) Fonts.mono() else Fonts.sans(),
                    fontSize = if (mono) 12.5.sp else 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.End,
                )
            }
        }
        if (switch != null) {
            Spacer(Modifier.width(10.dp))
            CompactSwitch(checked = switch, enabled = enabled)
        } else if (disclosure) {
            Spacer(Modifier.width(8.dp))
            StrokeIcon(Glyph.ChevronRight, Palette.TextGhost, 13.dp)
        }
    }
}

/** Section word above a group of rows: lowercase mono ghost, as the drawer's group words. */
@Composable
internal fun SettingsSectionLabel(text: String) {
    Text(
        tr(text).lowercase(),
        color = Palette.TextGhost,
        fontFamily = Fonts.mono(),
        fontSize = 11.sp,
        lineHeight = 15.sp,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 12.dp, top = 16.dp, bottom = 2.dp)
            .semantics { heading() },
    )
}

/**
 * The settings toggle: a 34 × 20 dp pill the row taps for (no ripple of its own). Greyscale off;
 * on = the aurora as the track with an accent thumb. Replaced the Material `Switch` (52 × 32), which
 * read as the heaviest thing on the sheet (owner 2026-09-20). The thumb now travels instead of
 * jumping — see [ToggleSwitch], shared with the house controls.
 */
@Composable
internal fun CompactSwitch(checked: Boolean, enabled: Boolean = true) {
    ToggleSwitch(checked = checked, enabled = enabled, width = 34.dp, height = 20.dp)
}
