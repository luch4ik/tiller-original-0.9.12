package online.luchik.helm

import kotlinx.serialization.json.*
import kotlin.test.*

class AutomationEventsTest {
    private fun event(id: String, at: Long, type: String = "bluetooth") = buildJsonObject {
        put("id", id); put("at", at); put("type", type)
    }
    @Test fun reconnectNeverReplaysStaleOrFutureTransitions() {
        val now = 500_000L
        val rows = listOf(event("stale", 199_999), event("fresh", 499_999), event("future", 500_001))
        assertEquals(listOf("fresh"), freshAutomationEvents(rows, now, true).map { it["id"]!!.jsonPrimitive.content })
    }
    @Test fun locationOptOutDropsQueuedLocationsAndQueueStaysBounded() {
        val rows = (0..299).map { event("bt-$it", 1_000) } + event("place", 1_000, "location")
        val withoutLocation = freshAutomationEvents(rows, 1_001, false)
        assertEquals(200, withoutLocation.size)
        assertTrue(withoutLocation.all { it["type"]!!.jsonPrimitive.content == "bluetooth" })
        assertEquals("bt-100", withoutLocation.first()["id"]!!.jsonPrimitive.content)
        assertEquals("place", freshAutomationEvents(rows, 1_001, true).last()["id"]!!.jsonPrimitive.content)
    }
    @Test fun malformedAndUnknownEventsDoNotReachTheWire() {
        val rows = listOf(buildJsonObject { put("id", "missing-time") }, event("bad-type", 1_000, "unknown"))
        assertTrue(freshAutomationEvents(rows, 1_001, true).isEmpty())
    }
}
