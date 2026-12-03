package online.luchik.helm.ui

import androidx.compose.runtime.compositionLocalOf

/**
 * How far the compact layout's navigation drawer is across the screen, 0 (closed) to 1 (open),
 * as a lambda so callers read it in the draw phase (graphicsLayer) and never recompose on it.
 * Desktop widths have no drawer and keep the default 0. The chat's composer fades on this
 * (owner 2026-09-20: "chat input box still visible when drawer open") — the fade follows the
 * drawer's own travel, so it is not a new animation.
 */
val LocalDrawerProgress = compositionLocalOf<() -> Float> { { 0f } }

/** Composer alpha for a drawer at [progress]: gone by half the drawer's travel. */
fun composerAlphaFor(progress: Float): Float = (1f - 2f * progress).coerceIn(0f, 1f)

/**
 * The compact layout publishes its drawer's swipe position here so the root glow ([online.luchik.helm.ui.fx.Backdrop])
 * can fade against it without a CompositionLocal crossing the root boundary. Read in the draw phase only.
 */
object DrawerSwipe {
    var progress: () -> Float = { 0f }
}
