package online.luchik.helm.digest

import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The worker's pending-receipt decision (AUDIT-2026-09-20 finding 13): a `failed` receipt and an id the
 * helm never reports back are terminal; only a receipt that is genuinely missing is re-offered, and at
 * most [MAX_DIGEST_RESUBMITS] times.
 */
class PendingDigestActionTest {
    @Test
    fun serverStatusesMapDirectly() {
        assertEquals(PendingDigestAction.Completed, pendingDigestAction("completed", hasId = true, resubmits = 0))
        assertEquals(PendingDigestAction.AwaitAnalysis, pendingDigestAction("running", hasId = true, resubmits = 0))
        assertEquals(PendingDigestAction.Failed, pendingDigestAction("failed", hasId = true, resubmits = 0))
    }

    @Test
    fun aFailedReceiptIsTerminalHoweverManyTimesItWasOffered() {
        for (n in 0..10) assertEquals(PendingDigestAction.Failed, pendingDigestAction("failed", hasId = true, resubmits = n))
    }

    @Test
    fun anUnknownIdIsResubmittedUntilTheCapThenGivenUp() {
        assertEquals(PendingDigestAction.Resubmit, pendingDigestAction(null, hasId = true, resubmits = 0))
        assertEquals(PendingDigestAction.Resubmit, pendingDigestAction(null, hasId = true, resubmits = MAX_DIGEST_RESUBMITS - 1))
        assertEquals(PendingDigestAction.GiveUp, pendingDigestAction(null, hasId = true, resubmits = MAX_DIGEST_RESUBMITS))
        assertEquals(PendingDigestAction.GiveUp, pendingDigestAction(null, hasId = true, resubmits = MAX_DIGEST_RESUBMITS + 5))
        assertEquals(3, MAX_DIGEST_RESUBMITS)
    }

    @Test
    fun aPayloadNeverAcknowledgedIsOfferedUntilTheCapToo() {
        // No id yet: the first POST never returned. Offer it — but the counter still applies, so a
        // helm that keeps refusing does not see the same bundle every period forever.
        assertEquals(PendingDigestAction.Resubmit, pendingDigestAction(null, hasId = false, resubmits = 0))
        assertEquals(PendingDigestAction.Resubmit, pendingDigestAction(null, hasId = false, resubmits = MAX_DIGEST_RESUBMITS + 5))
        assertEquals(PendingDigestAction.Resubmit, pendingDigestAction("weird", hasId = true, resubmits = 0))
    }
}
