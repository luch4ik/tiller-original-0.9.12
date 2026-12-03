package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import online.luchik.helm.state.ConnState

class ConnectionStatusTest {
    @Test fun progressNeverClaimsWorkWhileDisconnected() {
        assertEquals("Reconnecting — live progress unavailable", runProgressLabel(ConnState.Reconnecting, false, null))
        assertEquals("Sign in required — run status unavailable", runProgressLabel(ConnState.AuthRequired, false, null))
        assertEquals("Thinking", runProgressLabel(ConnState.Online, false, null))
        assertEquals("Waiting for your response", runProgressLabel(ConnState.Online, true, null))
    }
    @Test fun waitingOverridesRunningAndWatching() {
        assertEquals("Waiting for you · Hermes", connectionStatusLabel(true, ConnState.Online, false, "Hermes", true))
        assertEquals("Waiting for you · Hermes", connectionStatusLabel(true, ConnState.Online, true, "Hermes", true))
    }

    @Test fun reconnectingRemainsVisible() {
        assertEquals("Reconnecting…", connectionStatusLabel(true, ConnState.Reconnecting, false, "Hermes", true))
    }

    @Test fun normalStatusesRemainUnchanged() {
        assertEquals("Working · Hermes", connectionStatusLabel(true, ConnState.Online, false, "Hermes", false))
        assertEquals("Watching · Hermes", connectionStatusLabel(true, ConnState.Online, true, "Hermes", false))
        assertEquals("Hermes", connectionStatusLabel(false, ConnState.Online, false, "Hermes", false))
    }

    @Test fun liveActivityOnlyDecoratesAWatchedThread() {
        assertEquals("Watching · live · Hermes", connectionStatusLabel(true, ConnState.Online, true, "Hermes", false, liveActivity = true))
        assertEquals("Working · Hermes", connectionStatusLabel(true, ConnState.Online, false, "Hermes", false, liveActivity = true))
        assertEquals("Waiting for you · Hermes", connectionStatusLabel(true, ConnState.Online, true, "Hermes", true, liveActivity = true))
    }
}
