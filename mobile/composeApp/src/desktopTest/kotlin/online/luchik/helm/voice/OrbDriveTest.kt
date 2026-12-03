package online.luchik.helm.voice

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class OrbDriveTest {
    @Test
    fun startsIdleAndBlendsTowardTheState() {
        val drive = OrbDrive()
        val idle = drive.step(1f / 30f, OrbSignal())
        assertEquals(0.78f, idle.radius, 0.01f)
        drive.state = OrbState.Speaking
        repeat(15) { drive.step(1f / 30f, OrbSignal(output = 0.8f)) }
        val mid = drive.step(1f / 30f, OrbSignal(output = 0.8f))
        assertTrue(mid.ripOut > 0.3f && mid.ripOut < 0.9f, "half a second in, the blend should be under way: ${mid.ripOut}")
        repeat(120) { drive.step(1f / 30f, OrbSignal(output = 0.8f)) }
        val settled = drive.step(1f / 30f, OrbSignal(output = 0.8f))
        assertTrue(settled.ripOut > 0.98f, "after 4 s speaking should dominate: ${settled.ripOut}")
        assertTrue(settled.output > 0.75f, "the output level should have attacked to ~0.8: ${settled.output}")
    }

    @Test
    fun interruptedSnapsOnceAndDecays() {
        val drive = OrbDrive()
        drive.state = OrbState.Interrupted
        val first = drive.step(0f, OrbSignal())
        assertTrue(first.snap > 0.99f)
        repeat(6) { drive.step(1f / 30f, OrbSignal()) } // 0.2 s of the 0.35 s decay
        val later = drive.step(1f / 30f, OrbSignal())
        assertTrue(later.snap < first.snap && later.snap > 0f)
        drive.state = OrbState.Interrupted // re-setting the same state must not re-fire
        assertTrue(drive.step(1f / 30f, OrbSignal()).snap < later.snap)
    }

    @Test
    fun spinAdvancesWithTimeNotLevel() {
        val a = OrbDrive()
        val b = OrbDrive()
        repeat(30) { a.step(1f / 30f, OrbSignal()); b.step(1f / 30f, OrbSignal(input = 1f, output = 1f)) }
        assertEquals(a.step(0f, OrbSignal()).spin, b.step(0f, OrbSignal()).spin, 1e-4f)
    }

    @Test
    fun badMeterReadingsAreSilence() {
        val drive = OrbDrive()
        val p = drive.step(1f / 30f, OrbSignal(input = Float.NaN, output = Float.POSITIVE_INFINITY))
        assertEquals(0f, p.input); assertEquals(0f, p.output)
    }
}
