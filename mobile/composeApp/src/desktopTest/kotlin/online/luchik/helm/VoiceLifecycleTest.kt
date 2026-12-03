package online.luchik.helm

import kotlin.test.*

class VoiceLifecycleTest {
    @Test fun backgroundOptInAllowsLockButNotPairingChange() {
        assertNull(voiceSessionStopReason("https://helm/", "paired", "https://helm", "paired", true, true))
        assertContains(voiceSessionStopReason("https://helm", "paired", "https://helm", "other", true, false).orEmpty(), "workspace changed")
        assertContains(voiceSessionStopReason("https://helm", "paired", "https://other", "paired", true, false).orEmpty(), "workspace changed")
        assertNotNull(voiceSessionStopReason("https://helm", "paired", "https://helm", null, true, false))
    }
    @Test fun foregroundOnlyCallStopsOnLock() {
        assertNull(voiceSessionStopReason("https://helm", "paired", "https://helm", "paired", false, false))
        assertContains(voiceSessionStopReason("https://helm", "paired", "https://helm", "paired", false, true).orEmpty(), "phone locked")
    }
}
