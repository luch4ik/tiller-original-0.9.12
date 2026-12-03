package online.luchik.helm.state

import kotlin.test.*

class RecoveryTest {
    @Test fun unacknowledgedIdentitySurvivesProcessRecreation() {
        var disk = ""
        val first = SendRetry({ disk }, { disk = it })
        assertEquals("once", first.id("thread:text", { "once" }))
        val restored = SendRetry({ disk }, { disk = it })
        assertEquals("once", restored.id("thread:text", { "duplicate" }))
        restored.accepted("once")
        assertEquals("", disk)
    }
    @Test fun draftMustBelongToTheSameHelmAndThread() {
        val raw = """{"url":"https://test","thread":"t1","text":"unsent synthetic text"}"""
        assertEquals("unsent synthetic text", DraftRecovery.decode(raw, "https://test", "t1"))
        assertEquals("", DraftRecovery.decode(raw, "https://other", "t1"))
        assertEquals("", DraftRecovery.decode(raw, "https://test", "t2"))
        assertEquals("", DraftRecovery.decode("broken", "https://test", "t1"))
    }
    @Test fun retriesKeepAnIdentityUntilAcknowledged() {
        val retry = SendRetry()
        var seq = 0
        fun next() = "id-${++seq}"
        assertEquals("id-1", retry.id("same", ::next))
        assertEquals("id-1", retry.id("same", ::next))
        retry.accepted("old")
        assertEquals("id-1", retry.id("same", ::next))
        retry.accepted("id-1")
        assertEquals("id-2", retry.id("same", ::next))
        assertEquals("id-3", retry.id("different", ::next))
    }
}
