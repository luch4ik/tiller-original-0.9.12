package online.luchik.helm.ui

import android.provider.Settings
import online.luchik.helm.AppContext

/** Android's reduce-motion signal: "Remove animations" zeroes animator scale. */
actual fun systemReduceMotion(): Boolean = runCatching {
    Settings.Global.getFloat(
        AppContext.app.contentResolver,
        Settings.Global.ANIMATOR_DURATION_SCALE,
        1f,
    ) == 0f
}.getOrDefault(false)
