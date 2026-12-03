package online.luchik.helm.notify

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AwayPolicyTest {
    @Test fun startsWhenNothingBlocked() =
        assertEquals(AwayPolicy.StartAction.StartForeground, AwayPolicy.startAction(1_000L, 0L))

    @Test fun skipsWhileACooldownIsActive() =
        assertEquals(AwayPolicy.StartAction.SkipBlocked, AwayPolicy.startAction(1_000L, 1_000L + 1))

    @Test fun resumesOnceTheCooldownExpired() =
        assertEquals(AwayPolicy.StartAction.StartForeground, AwayPolicy.startAction(5_000L, 5_000L))

    @Test fun cooldownIsSixHours() = assertEquals(6L * 60 * 60 * 1000, AwayPolicy.FGS_COOLDOWN_MS)

    /** Opening the app restores background alerts at once, whatever refused a start before. */
    @Test fun aVisibleActivityBypassesTheCooldown() =
        assertEquals(AwayPolicy.StartAction.StartForeground, AwayPolicy.startAction(1_000L, 1_000L + AwayPolicy.FGS_COOLDOWN_MS, visible = true))

    @Test fun onlyARefusedExplicitStartArmsTheCooldown() {
        assertTrue(AwayPolicy.armsCooldown(explicitStart = true))
        // The sticky restart after a low-memory kill is refused from the background every time.
        assertFalse(AwayPolicy.armsCooldown(explicitStart = false))
    }
}
