package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals

/** The composer fades with the drawer's travel and is gone by half of it (owner 2026-09-20). */
class DrawerProgressTest {
    @Test
    fun closedDrawerLeavesTheComposerOpaque() {
        assertEquals(1f, composerAlphaFor(0f))
    }

    @Test
    fun composerIsGoneByHalfTheTravel() {
        assertEquals(0.5f, composerAlphaFor(0.25f))
        assertEquals(0f, composerAlphaFor(0.5f))
        assertEquals(0f, composerAlphaFor(1f))
    }

    @Test
    fun outOfRangeProgressIsClamped() {
        assertEquals(1f, composerAlphaFor(-0.3f))
        assertEquals(0f, composerAlphaFor(1.7f))
    }
}
