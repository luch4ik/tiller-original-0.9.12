package online.luchik.helm

import java.awt.Toolkit

/**
 * Process-level setup that must run before the first AWT window exists.
 *
 * Scale: Hyprland runs XWayland with force_zero_scaling, so the X screen is
 * the panel's native 2880x1800 and Java has to scale by the monitor's factor
 * itself. WM_CLASS: AWT derives it from the main class name
 * ("online-luchik-helm-MainKt"); the window rules and the bar want `tiller`.
 */
object DesktopHost {
    const val APP_CLASS = "tiller"

    /**
     * Logical scale for the Compose tree. Stock OpenJDK's X11 backend only
     * knows integer scale factors, so `sun.java2d.uiScale=1.5` is silently
     * ignored; the app instead lays out at AWT's 1x and overrides
     * LocalDensity with the focused monitor's real scale. TILLER_UI_SCALE
     * pins it by hand.
     */
    fun uiScale(): Float {
        val pinned = System.getenv("TILLER_UI_SCALE")?.toFloatOrNull()
        val scale = pinned
            ?: Hyprland.focusedScale()?.toFloat()
            ?: System.getenv("GDK_SCALE")?.toFloatOrNull()
            ?: 1f
        return scale.coerceIn(0.5f, 4f)
    }

    fun prepare() {
        // Composite embedded players in the scene so Compose clips/overlays
        // apply; native Swing overlays otherwise cover drawers and headers.
        System.setProperty("compose.interop.blending", "true")
        System.setProperty("awt.useSystemAAFontSettings", "on")
        System.setProperty("swing.aatext", "true")
        runCatching {
            val toolkit = Toolkit.getDefaultToolkit()
            val field = toolkit.javaClass.getDeclaredField("awtAppClassName")
            field.isAccessible = true
            field.set(null, APP_CLASS)
        }.onFailure {
            System.err.println("[tiller] WM_CLASS stays default (${it.javaClass.simpleName}); pass --add-opens java.desktop/sun.awt.X11=ALL-UNNAMED")
        }
    }
}
