package online.luchik.helm

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Location runs only for rules that need it, and then sparingly (owner audit 2026-10-24: 725 mAh of GPS a day with no rules). */
class AutomationLocationPolicyTest {
    private fun answer(body: String) = Json.parseToJsonElement(body).jsonObject

    @Test fun onlyAnExplicitYesFromTheHelmTurnsLocationOn() {
        assertTrue(automationNeedsLocation(answer("""{"device":{},"needs":{"location":true}}""")))
        assertFalse(automationNeedsLocation(answer("""{"device":{},"needs":{"location":false}}""")))
        // An older helm says nothing about needs: an updated phone stops draining anyway.
        assertFalse(automationNeedsLocation(answer("""{"device":{"id":"android-1"}}""")))
        assertFalse(automationNeedsLocation(answer("""{"accepted":1,"ignored":0}""")))
        assertFalse(automationNeedsLocation(null))
    }

    @Test fun aFixIsSentFirstThenAfterARealMoveOrForTheHelmsFreshnessWindow() {
        assertTrue(automationFixDue(lastSentAt = null, movedMeters = null, at = 0))
        assertFalse(automationFixDue(lastSentAt = 0, movedMeters = 30f, at = 2 * 60_000L), "a small drift two minutes later stays home")
        assertTrue(automationFixDue(lastSentAt = 0, movedMeters = 150f, at = 2 * 60_000L), "a real move goes at once")
        assertTrue(automationFixDue(lastSentAt = 0, movedMeters = 0f, at = AUTOMATION_FIX_KEEPALIVE_MS), "standing still still refreshes")
        // The helm calls a fix older than ten minutes unknown: two sampling intervals must fit inside it.
        assertTrue(2 * AUTOMATION_FIX_INTERVAL_MS <= 10 * 60_000L)
        assertTrue(AUTOMATION_FIX_KEEPALIVE_MS < AUTOMATION_FIX_INTERVAL_MS)
        assertEquals(5 * 60_000L, AUTOMATION_FIX_INTERVAL_MS)
    }
}
