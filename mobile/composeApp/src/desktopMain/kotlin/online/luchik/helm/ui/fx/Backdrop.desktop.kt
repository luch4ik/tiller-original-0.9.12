package online.luchik.helm.ui.fx

/** Hyprland already shows the real wallpaper through the translucent `tiller` window (windowrules.lua). */
actual val backdropPaintedByApp: Boolean = false

actual fun fxLog(message: String) { System.err.println("TillerFx $message") }
