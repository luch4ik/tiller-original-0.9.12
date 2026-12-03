package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class HomeSwitchCodeTest {
    @Test
    fun onlyPowerGangsBecomeActions() {
        assertTrue(isPowerSwitchCode("switch"))
        assertTrue(isPowerSwitchCode("switch_led"))
        assertTrue(isPowerSwitchCode("switch_1"))
        assertTrue(isPowerSwitchCode("switch_12"))

        assertFalse(isPowerSwitchCode("switch_backlight"))
        assertFalse(isPowerSwitchCode("switch_inching"))
        assertFalse(isPowerSwitchCode("switch_mode"))
    }
}
