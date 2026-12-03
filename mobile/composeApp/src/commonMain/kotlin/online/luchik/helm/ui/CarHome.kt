package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.material3.Text
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import online.luchik.helm.state.HelmSession

/**
 * How much larger the car host draws Tiller than the head unit's own density would. The head unit
 * sits at arm's length, and Tiller's controls are phone-sized (44 dp targets, 13-15 sp text) where
 * Google's Design for Driving asks for 76 dp and 24 sp; one uniform factor lifts every car surface
 * (transcript, sheets, composer) without restyling shared components. Tune here; verified with
 * mobile/ui-tests/car-preview.sh at 800x480, 1280x720, 1920x1080 and 1920x720.
 */
internal const val CAR_UI_SCALE = 1.2f

/** Wraps a car host's content in [CAR_UI_SCALE]. Touch slop and native views are unaffected. */
@Composable
internal fun CarScale(content: @Composable () -> Unit) {
    val base = LocalDensity.current
    CompositionLocalProvider(LocalDensity provides Density(base.density * CAR_UI_SCALE, base.fontScale), content = content)
}

/**
 * The Android Auto home: a few glanceable, voice-first actions at head-unit distance. Targets are
 * ≥76 dp and text ≥24 sp per Google's Design for Driving, which the phone hero's dense rows are not.
 * Everything here reaches its result in at most two taps. The ui lane owns the global redesign; this
 * is car-only and rendered only under [SheetHost.Car]. Gate and light calls are the session's
 * existing routes — no new device code, and nothing fires without a real tap.
 */
@Composable
internal fun CarQuickActions(session: HelmSession, onOpenSheet: (SheetKind) -> Unit) {
    val carMenu = LocalCarPicker.current
    val home = session.home
    // Keep the house readable while the car home shows, so "Lights" lands on live state and the
    // helm's demand window stays open (the same cadence HomeSheet uses). Dies with the screen.
    LaunchedEffect(session) {
        while (true) {
            home.open()
            delay(60_000)
        }
    }

    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        // Voice first and largest: the one a driver should reach for.
        CarActionTile(
            glyph = Glyph.Mic,
            title = tr("Talk to Tiller"),
            sub = tr("Hands-free · ask or command"),
            tall = true,
        ) { onOpenSheet(SheetKind.Voice) }

        // Side by side on a full-width car home; stacked when the column is narrow (the rail
        // unfolded on an 800 dp head unit left ~200 dp per tile and wrapped "Gate" letter by letter).
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val lights: @Composable (Modifier) -> Unit = { modifier ->
                CarActionTile(
                    glyph = Glyph.Bulb,
                    title = tr("Lights"),
                    sub = lightsSummary(session),
                    modifier = modifier,
                ) { onOpenSheet(SheetKind.Home) }
            }
            if (maxWidth >= CAR_TILES_SIDE_BY_SIDE) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    CarGateTile(session, carMenu, Modifier.weight(1f))
                    lights(Modifier.weight(1f))
                }
            } else {
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    CarGateTile(session, carMenu, Modifier.fillMaxWidth())
                    lights(Modifier.fillMaxWidth())
                }
            }
        }
    }
}

/** Below this width two tiles cannot hold a 24 sp title and a sub line each. */
private val CAR_TILES_SIDE_BY_SIDE = 520.dp

/** One gang-count line so "Lights" shows something true before the house sheet opens. */
@Composable
private fun lightsSummary(session: HelmSession): String {
    val home = session.home
    val devices = home.devices
    return when {
        devices == null -> tr("Open the house")
        else -> {
            val on = devices.filter { it.online }.sumOf { device -> home.switchCodes(device).count { home.switchOn(device, it) } }
            if (on > 0) "$on on · tap for all" else tr("Tap for all")
        }
    }
}

/**
 * Gate: two deliberate taps so a bump never opens it while driving. The first arms, the second
 * sends the main gate; a long press offers the other gates through the car picker (no popup window
 * on the car display). Mirrors the proven PalGateSuggestion routes.
 */
@Composable
private fun CarGateTile(session: HelmSession, carMenu: CarPickerHost, modifier: Modifier) {
    var armed by remember { mutableStateOf(false) }
    val state = session.gateState
    LaunchedEffect(armed) { if (armed) { delay(4000); armed = false } }
    val sub = when {
        state == "opening" -> tr("Sending…")
        state?.startsWith("sent") == true -> tr("Sent · check it")
        armed -> tr("Tap again to open")
        else -> tr("Main · hold for others")
    }
    CarActionTile(
        glyph = Glyph.Shield,
        title = tr("Gate"),
        sub = sub,
        accent = armed,
        modifier = modifier,
        onLongClick = {
            armed = false
            carMenu.open(CarPickerSpec(
                tr("Open which gate?"),
                listOf(
                    CarPickerOption("btzet", tr("Main gate")),
                    CarPickerOption("shlomi", tr("Gate B gate")),
                    CarPickerOption("trio", tr("Third gate · Site C")),
                ),
                onPick = { session.openGate(it) },
            ))
        },
    ) {
        if (armed) { armed = false; session.openGate("btzet") } else armed = true
    }
}

@Composable
private fun CarActionTile(
    glyph: Glyph,
    title: String,
    sub: String,
    modifier: Modifier = Modifier,
    tall: Boolean = false,
    accent: Boolean = false,
    onLongClick: (() -> Unit)? = null,
    onTap: () -> Unit,
) {
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = if (tall) 96.dp else 84.dp)
            .background(if (accent) Palette.Accent.copy(alpha = 0.22f) else Palette.Raised, RoundedCornerShape(24.dp))
            .semantics { contentDescription = "$title. $sub" }
            .pressable(onLongClick = onLongClick, onClick = onTap)
            .padding(horizontal = 20.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        StrokeIcon(glyph, Palette.Accent, if (tall) 34.dp else 28.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(title, color = Palette.Text, fontSize = if (tall) 28.sp else 24.sp, fontWeight = FontWeight.Medium,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(sub, color = Palette.TextFaint, fontSize = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        StrokeIcon(Glyph.ChevronRight, Palette.TextFaint, 20.dp)
    }
}

/** One car-picker choice (gate list and other car menus): a full-width ≥76 dp target, not a phone row. */
@Composable
internal fun CarPickerRow(option: CarPickerOption, current: Boolean, onTap: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 76.dp)
            .background(if (current) Palette.Accent.copy(alpha = 0.18f) else Palette.Raised, RoundedCornerShape(20.dp))
            .semantics { contentDescription = option.label + (option.sub?.let { ". $it" } ?: "") }
            .pressable(onClick = onTap)
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        option.glyph?.let { StrokeIcon(it, Palette.Accent, 24.dp) }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(option.label, color = Palette.Text, fontSize = 22.sp, fontWeight = FontWeight.Medium)
            option.sub?.let { Text(it, color = Palette.TextFaint, fontSize = 15.sp) }
        }
        StrokeIcon(Glyph.ChevronRight, Palette.TextFaint, 20.dp)
    }
}
