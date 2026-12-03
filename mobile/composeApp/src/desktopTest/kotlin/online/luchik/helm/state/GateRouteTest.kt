package online.luchik.helm.state

import kotlin.test.Test
import kotlin.test.assertEquals

/** Same table as server/src/palgate.test.ts: the row must name the gate the helm will open. */
class GateRouteTest {
    // 2026-08-05 is summer time in Israel (UTC+3), 2026-11-05 winter (UTC+2).
    private fun utc(month: Int, day: Int, hour: Int, minute: Int = 0): Long =
        java.time.ZonedDateTime.of(2026, month, day, hour, minute, 0, 0, java.time.ZoneOffset.UTC).toInstant().toEpochMilli()

    private fun gateAt(ms: Long) = autoGate(ms, zoneOffsetMinutes(GATE_ZONE, ms))

    @Test fun summerHoursMatchTheHelm() {
        assertEquals("btzet", gateAt(utc(8, 5, 3)))      // 06:00 local
        assertEquals("trio", gateAt(utc(8, 5, 4)))       // 07:00 local
        assertEquals("trio", gateAt(utc(8, 5, 11, 59)))  // 14:59 local
        assertEquals("btzet", gateAt(utc(8, 5, 12)))     // 15:00 local
        assertEquals("btzet", gateAt(utc(8, 5, 21)))     // 00:00 local
    }

    @Test fun winterHoursFollowTheShiftedOffset() {
        assertEquals(120, zoneOffsetMinutes(GATE_ZONE, utc(11, 5, 12)))
        assertEquals("btzet", gateAt(utc(11, 5, 4, 59))) // 06:59 local
        assertEquals("trio", gateAt(utc(11, 5, 5)))      // 07:00 local
        assertEquals("trio", gateAt(utc(11, 5, 12, 59))) // 14:59 local
        assertEquals("btzet", gateAt(utc(11, 5, 13)))    // 15:00 local
    }

    @Test fun offsetsBeforeTheEpochAndAcrossMidnightWrap() {
        assertEquals("btzet", autoGate(0, -60))          // 23:00 the day before
        assertEquals("trio", autoGate(0, 8 * 60))        // 08:00
    }

    @Test fun gatesHaveSpokenNames() {
        assertEquals("third gate", gateName("trio"))
        assertEquals("main gate", gateName("btzet"))
        assertEquals("Gate B gate", gateName("shlomi"))
        assertEquals("gate", gateName(null))
    }
}
