package online.luchik.helm.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import online.luchik.helm.Storage
import online.luchik.helm.state.AccentColor
import online.luchik.helm.state.AppPreferences
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AccentTest {
    @Test
    fun unknownStoredValuesUseDefault() {
        assertEquals(AccentColor.Lavender, AccentColor.fromId(null))
        assertEquals(AccentColor.Lavender, AccentColor.fromId("invalid"))
        AccentColor.entries.forEach { assertEquals(it, AccentColor.fromId(it.id)) }
    }

    @Test
    fun selectionPersistsAndAllAliasesFollowImmediately() {
        val previous = AppPreferences.accent
        val stored = Storage.get("accentColor")
        val warning = Palette.Warn
        val error = Palette.Bad
        try {
            AccentColor.entries.forEach { choice ->
                AppPreferences.updateAccent(choice)
                val color = Color(choice.argb)
                assertEquals(choice, AccentColor.fromId(Storage.get("accentColor")))
                assertEquals(color, Palette.Accent)
                assertEquals(color, Palette.Mauve)
                assertEquals(color, Palette.Ok)
                // Owner's rule: sage (or any accent) never colours links.
                assertEquals(Color(0xFFD6D6D6), Palette.Link)
                assertEquals(color.copy(alpha = 0.10f), Palette.LiveWash)
                assertEquals(color.copy(alpha = 0.08f), Palette.AddWash)
                val scheme = tillerColorScheme()
                assertEquals(color, scheme.primary)
                assertEquals(color, scheme.secondary)
                assertEquals(color, scheme.tertiary)
                assertEquals(color, scheme.surfaceTint)
                assertEquals(Palette.MauveDeep, scheme.primaryContainer)
                assertEquals(warning, Palette.Warn)
                assertEquals(error, Palette.Bad)
                assertTrue((color.luminance() + 0.05f) / (Palette.Highest.luminance() + 0.05f) >= 4.5f)
            }
        } finally {
            AppPreferences.updateAccent(previous)
            Storage.put("accentColor", stored.orEmpty())
        }
    }
}
