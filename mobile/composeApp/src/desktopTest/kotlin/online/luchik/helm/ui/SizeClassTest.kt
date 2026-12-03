package online.luchik.helm.ui

import androidx.compose.ui.unit.dp
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Desktop layout contract from docs/design/DESKTOP-APP-2026-09-19.md §5 and §8. */
class SizeClassTest {
    @Test
    fun widthsMapToTheThreePhaseOneClasses() {
        // Phone and the narrowest grid column stay on the drawer layout.
        assertEquals(SizeClass.Compact, sizeClassFor(360.dp))
        assertEquals(SizeClass.Compact, sizeClassFor(559.dp))
        // 560 adds the permanent rail; 533–804 px columns at 1.5x land here.
        assertEquals(SizeClass.Medium, sizeClassFor(560.dp))
        assertEquals(SizeClass.Medium, sizeClassFor(804.dp))
        assertEquals(SizeClass.Medium, sizeClassFor(1099.dp))
        // 1100 adds the 380 dp context pane.
        assertEquals(SizeClass.Expanded, sizeClassFor(1100.dp))
        assertEquals(SizeClass.Expanded, sizeClassFor(1920.dp))
    }

    @Test
    fun onlyPickerAndSettingsSheetsMoveIntoThePane() {
        val hosted = SheetKind.entries.filter { it.inPane }
        assertEquals(
            listOf(SheetKind.Models, SheetKind.Mode, SheetKind.Workdir, SheetKind.Settings, SheetKind.Home),
            hosted,
        )
        // Calls, Voice and Music keep their own surfaces on every size class.
        assertFalse(SheetKind.Calls.inPane)
        assertFalse(SheetKind.Voice.inPane)
        assertFalse(SheetKind.Music.inPane)
        assertTrue(hosted.none { it == SheetKind.Calls })
    }
}
