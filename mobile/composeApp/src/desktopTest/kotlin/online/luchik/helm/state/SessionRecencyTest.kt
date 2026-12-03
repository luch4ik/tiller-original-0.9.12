package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SessionRecencyTest {
    @Test fun fifteenMinuteBoundaryAndSelection() {
        val now = 1789821089000L
        val seconds = now / 1000
        assertFalse(subduedSession(seconds - 900, now))
        assertTrue(subduedSession(seconds - 901, now))
        assertFalse(subduedSession(seconds - 901, now, current = true))
        assertFalse(subduedSession(seconds + 60, now))
        assertTrue(subduedSession(0, now))
    }
}
