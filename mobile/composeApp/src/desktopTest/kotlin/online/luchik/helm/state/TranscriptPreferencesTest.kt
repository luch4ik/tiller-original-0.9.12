package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class TranscriptPreferencesTest {
    @Test
    fun missingOrUnknownPreferenceDefaultsCollapsed() {
        assertFalse(agentWorkExpandedFromStorage(null))
        assertFalse(agentWorkExpandedFromStorage(""))
        assertFalse(agentWorkExpandedFromStorage("collapsed"))
        assertFalse(agentWorkExpandedFromStorage("yes"))
    }

    @Test
    fun onlyExplicitExpandedValueOpensAgentWork() {
        assertTrue(agentWorkExpandedFromStorage("expanded"))
    }
}
