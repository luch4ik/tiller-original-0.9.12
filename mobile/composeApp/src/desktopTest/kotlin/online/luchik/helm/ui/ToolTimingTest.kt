package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class ToolTimingTest {
    @Test fun ageUsesReceiptTimeAndDoesNotInventHistory() {
        assertNull(relativeToolAge(null, 1000))
        assertNull(relativeToolAge(0, 1000))
        assertEquals("just now", relativeToolAge(1000, 500))
        assertEquals("12s ago", relativeToolAge(1000, 13000))
        assertEquals("1m ago", relativeToolAge(1000, 61000))
        assertEquals("1h ago", relativeToolAge(1000, 3601000))
        assertEquals("1d ago", relativeToolAge(1000, 86401000))
    }
}
