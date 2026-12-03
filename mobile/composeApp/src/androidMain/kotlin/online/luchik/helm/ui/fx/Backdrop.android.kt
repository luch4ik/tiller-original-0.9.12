package online.luchik.helm.ui.fx

/** The app paints the field itself here (no compositor wallpaper). Owner 2026-09-19 20:2x: Warp back, lower half, curving edge. */
actual val backdropPaintedByApp: Boolean = true

actual fun fxLog(message: String) { android.util.Log.w("TillerFx", message) }
