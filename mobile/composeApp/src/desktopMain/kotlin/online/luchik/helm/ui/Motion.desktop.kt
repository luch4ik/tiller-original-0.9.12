package online.luchik.helm.ui

import java.awt.Toolkit

/**
 * Desktop's reduce-motion signal. This was a hard-coded `false` until
 * 2026-09-04 — the only one of the three actuals that answered nothing, so a
 * desktop user who had asked the OS for less motion got the in-app toggle and
 * nothing else.
 *
 * Both hosts expose it; the JDK surfaces them through the same desktop-property
 * table:
 *
 *   Windows  awt.win.SPI_GETCLIENTAREAANIMATION   false when animations are off
 *   macOS    (no AWT key)                          read below
 *
 * macOS has no AWT desktop property for `accessibilityDisplayShouldReduceMotion`,
 * so it is read straight out of the preference domain instead. Both paths are
 * best-effort: an unknown value, an absent key or a sandboxed process all fall
 * through to "motion is fine", which is the safe default for a preference that
 * only ever removes things.
 */
actual fun systemReduceMotion(): Boolean = runCatching {
    val os = System.getProperty("os.name")?.lowercase().orEmpty()
    when {
        os.contains("win") -> {
            val animations = Toolkit.getDefaultToolkit()
                .getDesktopProperty("awt.win.SPI_GETCLIENTAREAANIMATION") as? Boolean
            animations == false
        }
        os.contains("mac") -> {
            val process = ProcessBuilder(
                "defaults", "read", "com.apple.universalaccess", "reduceMotion",
            ).redirectErrorStream(true).start()
            val answer = process.inputStream.bufferedReader().readText().trim()
            process.waitFor()
            answer == "1"
        }
        else -> false
    }
}.getOrDefault(false)
