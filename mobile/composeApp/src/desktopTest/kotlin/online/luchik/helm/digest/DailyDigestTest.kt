package online.luchik.helm.digest

import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DailyDigestTest {
    // Asia/Jerusalem in September: UTC+3.
    private val il = 180
    private val hour = 3_600_000L
    private val minute = 60_000L

    /** 2026-09-18 00:00 local (UTC+3) = 2026-09-17 21:00Z. */
    private val midnight = daysFromCivil(2026, 9, 18) * DAY_MS - il * minute

    @Test
    fun civilRoundTrips() {
        assertEquals(0L, daysFromCivil(1970, 1, 1))
        assertEquals(Triple(1970, 1, 1), civilFromDays(0))
        assertEquals(Triple(2026, 9, 18), civilFromDays(daysFromCivil(2026, 9, 18)))
        assertEquals(Triple(2024, 2, 29), civilFromDays(daysFromCivil(2024, 2, 29)))
        assertEquals(Triple(1999, 12, 31), civilFromDays(daysFromCivil(2000, 1, 1) - 1))
    }

    @Test
    fun firstRunTodayScansFromLocalMidnight() {
        val now = midnight + 21 * hour + 30 * minute
        val window = digestWindow(now, lastDigestAt = null, zoneOffsetMinutes = il)
        assertEquals("2026-09-18", window.day)
        assertEquals(midnight, window.fromMs)
    }

    @Test
    fun ranYesterdayStillScansFromMidnight() {
        val now = midnight + 21 * hour + 30 * minute
        val yesterday = midnight - DAY_MS + 21 * hour + 31 * minute
        val window = digestWindow(now, yesterday, il)
        assertEquals("2026-09-18", window.day)
        assertEquals(midnight, window.fromMs)
    }

    @Test
    fun alreadyRanTodayScansFromThatRun() {
        val earlier = midnight + 21 * hour + 31 * minute
        val now = midnight + 22 * hour + 45 * minute
        val window = digestWindow(now, earlier, il)
        assertEquals("2026-09-18", window.day)
        assertEquals(earlier, window.fromMs)
    }

    @Test
    fun dayFollowsTheLocalZoneNotUtc() {
        // 23:30 UTC on the 17th is already 02:30 on the 18th in Israel.
        val now = daysFromCivil(2026, 9, 17) * DAY_MS + 23 * hour + 30 * minute
        assertEquals("2026-09-18", digestWindow(now, null, il).day)
        assertEquals("2026-09-17", digestWindow(now, null, 0).day)
        // A future "last digest" (clock moved back) cannot push the window past now.
        assertEquals(now, digestWindow(now, now + hour, il).fromMs)
    }

    @Test
    fun nextOccurrenceIsTodayWhenAheadElseTomorrow() {
        val morning = midnight + 9 * hour
        assertEquals(12 * hour + 30 * minute, nextOccurrenceDelayMs(morning, 21, 30, il))
        val late = midnight + 22 * hour
        assertEquals(23 * hour + 30 * minute, nextOccurrenceDelayMs(late, 21, 30, il))
        val exact = midnight + 21 * hour + 30 * minute
        assertEquals(DAY_MS, nextOccurrenceDelayMs(exact, 21, 30, il))
    }

    @Test
    fun smsTypeMapsToDirection() {
        assertEquals("in", smsDirection(1))
        assertEquals("out", smsDirection(2))
        assertNull(smsDirection(3)) // draft
        assertNull(smsDirection(4)) // outbox
        assertNull(smsDirection(5)) // failed
        assertNull(smsDirection(6)) // queued
        assertNull(smsDirection(0))
    }

    @Test
    fun recordingStartReadsTheSamsungStamp() {
        val added = (midnight + 14 * hour + 20 * minute) / 1000 // indexed a few minutes after the call
        val start = recordingStartSeconds("Call recording Dana Kitchen_260918_141530.m4a", added, 4 * minute, il)
        assertEquals((midnight + 14 * hour + 15 * minute + 30_000L) / 1000, start)
        // No stamp: back off from the add time by the duration.
        assertEquals(added - 240, recordingStartSeconds("voice.m4a", added, 4 * minute, il))
        // A stamp from another day is not this call's.
        assertEquals(added - 240, recordingStartSeconds("Call_200101_000000.m4a", added, 4 * minute, il))
    }

    @Test
    fun payloadEnforcesTheHelmCaps() {
        val calls = (1..70).map { i ->
            DigestCall("c$i", "Contact $i", "Call recording $i.m4a", 1_000L + i, 60_000L, "x".repeat(70_000))
        }
        val sms = (1..600).map { i -> DigestSms(1_000L + i, if (i % 2 == 0) "in" else "out", "+9725000$i", null, "hi $i") }
        val body = DigestPayload.build("2026-09-18", "Asia/Jerusalem", calls, sms, "note")

        assertEquals("2026-09-18", body["day"]!!.jsonPrimitive.content)
        assertEquals("Asia/Jerusalem", body["tz"]!!.jsonPrimitive.content)
        assertEquals("note", body["note"]!!.jsonPrimitive.content)

        val outCalls = body["calls"]!!.jsonArray
        assertEquals(DigestPayload.MAX_CALLS, outCalls.size)
        // Newest survive, in chronological order.
        assertEquals("c11", outCalls.first().jsonObject["callId"]!!.jsonPrimitive.content)
        assertEquals("c70", outCalls.last().jsonObject["callId"]!!.jsonPrimitive.content)
        assertTrue(outCalls.all { it.jsonObject["transcript"]!!.jsonPrimitive.content.length == DigestPayload.MAX_TRANSCRIPT })

        val outSms = body["sms"]!!.jsonArray
        assertEquals(DigestPayload.MAX_SMS, outSms.size)
        assertEquals(1_101L, outSms.first().jsonObject["at"]!!.jsonPrimitive.content.toLong())
        assertEquals(1_600L, outSms.last().jsonObject["at"]!!.jsonPrimitive.content.toLong())
        assertFalse(outSms.first().jsonObject.containsKey("name"))
    }

    @Test
    fun payloadKeepsNamesAndOmitsEmptyNote() {
        val body = DigestPayload.build(
            "2026-09-18", "Asia/Jerusalem",
            listOf(DigestCall("c1", "Dana", "Call recording Dana_260918.m4a", 10L, 20L, "hello")),
            listOf(DigestSms(5L, "in", "+10000000000", "Dana", "on my way")),
            note = "",
        )
        assertFalse(body.containsKey("note"))
        assertEquals("Dana", body["sms"]!!.jsonArray.single().jsonObject["name"]!!.jsonPrimitive.content)
        assertEquals("hello", body["calls"]!!.jsonArray.single().jsonObject["transcript"]!!.jsonPrimitive.content)
    }

    @Test
    fun statusLineReadsAsTheOwnerSees() {
        val now = midnight + 22 * hour
        assertEquals("Last digest: never", digestStatusLine(now, null, null, il))
        assertEquals("Last digest: never · nothing to digest", digestStatusLine(now, null, "nothing to digest", il))
        assertEquals(
            "Last digest: today 21:31 · 3 calls, 12 SMS",
            digestStatusLine(now, midnight + 21 * hour + 31 * minute, "3 calls, 12 SMS", il),
        )
        assertEquals(
            "Last digest: yesterday 21:30 · 1 call, 0 SMS",
            digestStatusLine(now, midnight - DAY_MS + 21 * hour + 30 * minute, "1 call, 0 SMS", il),
        )
        assertEquals(
            "Last digest: 2026-09-10 21:30",
            digestStatusLine(now, midnight - 8 * DAY_MS + 21 * hour + 30 * minute, "", il),
        )
        // Fixed words go through the translator; free-form status too.
        assertEquals(
            "Последний дайджест: сегодня 21:31 · 3 calls",
            digestStatusLine(now, midnight + 21 * hour + 31 * minute, "3 calls", il) {
                mapOf("Last digest" to "Последний дайджест", "today" to "сегодня")[it] ?: it
            },
        )
        assertEquals("21:30", clockLabel(21, 30))
        assertEquals("09:05", clockLabel(9, 5))
    }
}
