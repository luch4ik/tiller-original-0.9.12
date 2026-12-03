package online.luchik.helm.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import dev.chrisbanes.haze.HazeInputScale
import dev.chrisbanes.haze.HazeState
import dev.chrisbanes.haze.HazeTint
import dev.chrisbanes.haze.hazeEffect

/** Black at 85 % over the blur: the drawer stays AMOLED black, the room behind it is a deep blurred hint. */
private val Ink = Color.Black.copy(alpha = 0.85f)
/** Without a blur (no HazeState, or a device that cannot blur) the pane is nearly solid black. */
private val InkFlat = Color.Black.copy(alpha = 0.96f)

/**
 * The blur source the drawer looks through: the app content marks itself with
 * `Modifier.hazeSource(state)` and provides the state here. Null where nothing
 * provides it (desktop rail, tests): the pane is near-solid black then.
 */
val LocalHazeState = compositionLocalOf<HazeState?> { null }

/**
 * The drawer's pane (owner, 2026-09-20 00:2x: "make it same color, now 80-90
 * blur"): black, with the room behind it blurred 85 dp (Haze) under black at
 * 85 % — a black glass, not a grey one, and no gloss. It paints no field of
 * its own; the home glow belongs to the room. Where Haze cannot blur (no
 * source, Android < 12) the pane is near-solid black. The web drawer blurs
 * with `backdrop-filter`; the desktop keeps Hyprland's compositor glass.
 */
@Composable
fun Modifier.smokedGlass(): Modifier {
    val haze = LocalHazeState.current
    return if (haze != null) {
        hazeEffect(state = haze) {
            blurRadius = 85.dp
            // An 85 dp blur resolves nothing finer than ~30 px: blur a third-size copy of the room (Haze
            // scales the radius along), which is the same picture for a fraction of the passes — the
            // full-size blur cost 4–18 ms per drawer frame on the S23+ (2026-09-20 review).
            inputScale = HazeInputScale.Fixed(0.33f)
            backgroundColor = Color.Black
            tints = listOf(HazeTint(Ink))
            fallbackTint = HazeTint(InkFlat)
            noiseFactor = 0f
        }
    } else {
        drawBehind { drawRect(InkFlat) }
    }
}
