package online.luchik.helm.ui.fx

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** The room's glow re-lights on events and always comes back to rest; this pins the arithmetic. */
class GlowTest {
    // Glow is a singleton with a monotonic clock: each test starts far past the previous one so every
    // earlier pulse has decayed, and test times are relative to that origin. JUnit makes a new instance
    // per method, so the origin lives in the companion.
    private companion object { var origin = 0L }
    private fun at(ms: Long) = Glow.clock((origin + ms) * 1_000_000L)

    private fun reset() {
        origin += 100_000_000L
        Glow.running(false)
        Glow.voice(null)
        Glow.base = Glow.EMBER
        at(0)
        assertEquals(Glow.EMBER, Glow.level(), 1e-5f)
        assertFalse(Glow.animating)
    }

    @Test
    fun aPulseLiftsTheGlowAndDecaysBackToRest() {
        reset()
        at(1_000); Glow.pulse(0.6f, 900)
        assertEquals(Glow.EMBER + 0.6f, Glow.level(), 1e-5f)
        assertTrue(Glow.animating)
        at(1_450)
        val mid = Glow.level()
        assertTrue(mid > Glow.EMBER && mid < Glow.EMBER + 0.6f, "mid-decay should sit between rest and peak ($mid)")
        at(1_950)
        assertEquals(Glow.EMBER, Glow.level(), 1e-5f)
        assertFalse(Glow.animating)
    }

    @Test
    fun typingStacksALittleAndCapsThenFadesWithinASecond() {
        reset()
        at(2_000); Glow.tick(); val one = Glow.level()
        at(2_050); Glow.tick(); val two = Glow.level()
        assertTrue(two > one, "a second keystroke stacks ($one → $two)")
        for (i in 0 until 20) { at(2_100 + i * 40L); Glow.tick() }
        assertTrue(Glow.level() <= Glow.EMBER + 0.35f + 1e-4f, "typing lift is capped (${Glow.level()})")
        at(3_600)
        assertEquals(Glow.EMBER, Glow.level(), 1e-5f)
    }

    @Test
    fun aRunningTurnBreathesAndPulsesAtBothEnds() {
        reset()
        at(5_000); Glow.running(true)
        assertTrue(Glow.breathing)
        assertTrue(Glow.level() > Glow.EMBER + 0.5f, "the start of a turn re-lights (${Glow.level()})")
        at(7_000)
        val a = Glow.level(); at(7_650); val b = Glow.level()
        assertTrue(a != b && Glow.animating, "breathing keeps the glow moving ($a vs $b)")
        assertTrue(Glow.steady, "a breath with no pulse decaying is steady motion (30 Hz is enough)")
        Glow.pulse(0.5f); at(7_700)
        assertFalse(Glow.steady, "a pulse on top of the breath is not steady: every frame again")
        at(9_000)
        assertTrue(Glow.level() in Glow.EMBER..(Glow.EMBER + 0.25f), "breath stays a whisper above rest (${Glow.level()})")
        Glow.running(false)
        assertFalse(Glow.breathing)
        assertTrue(Glow.level() > Glow.EMBER + 0.4f, "the end of a turn re-lights too (${Glow.level()})")
        at(10_500)
        assertEquals(Glow.EMBER, Glow.level(), 1e-5f)
    }

    @Test
    fun theHomeRestsAtFullAndReLightsIntoItsHeadroom() {
        reset()
        Glow.base = Glow.HOME
        at(20_000)
        assertEquals(Glow.HOME, Glow.level(), 1e-6f)
        Glow.pulse(0.7f); at(20_001)
        val drawer = Glow.level()
        assertTrue(drawer > Glow.HOME + 0.15f && drawer < Glow.MAX, "a drawer pulse brightens the home but leaves room ($drawer)")
        Glow.pulse(1f); Glow.tick(); at(20_002)
        assertEquals(Glow.MAX, Glow.level(), 1e-6f)
        at(21_500)
        assertEquals(Glow.HOME, Glow.level(), 1e-6f)
        assertFalse(Glow.animating)
        Glow.base = Glow.EMBER
    }

    @Test
    fun aLiveVoiceCallLetsTheGlowFollowTheVoicesThenLetsGo() {
        reset()
        var speech = 0f
        at(50_000); Glow.voice { Glow.VoiceLevels(0f, speech) }
        assertTrue(Glow.animating, "the glow runs while a call is live")
        for (i in 1..30) at(50_000 + i * 16L)                 // half a second of silence: rest
        assertEquals(Glow.EMBER, Glow.level(), 0.02f)
        speech = 1f
        for (i in 1..12) at(50_480 + i * 16L)                 // ~200 ms of speech: a quick attack
        assertTrue(Glow.level() > Glow.EMBER + 0.6f, "speech lifts the glow fast (${Glow.level()})")
        speech = 0f
        for (i in 1..6) at(50_672 + i * 16L)                  // 100 ms after it stops: still mostly lit
        assertTrue(Glow.level() > Glow.EMBER + 0.4f, "the release is slower than the attack (${Glow.level()})")
        Glow.voice(null)
        for (i in 1..130) at(50_768 + i * 16L)                // two seconds after the call: let go
        assertEquals(Glow.EMBER, Glow.level(), 1e-5f)
        assertFalse(Glow.animating)
    }

    /**
     * The exact sequence VoiceStage runs: `voice(source)` + `pulse(0.9f)` when the call goes live, then
     * `voice(null)` + `pulse(0.7f)` when it ends. Without the second half the glow never parks (finding 5,
     * AUDIT-2026-09-20) — pinned here from both sides.
     */
    @Test
    fun aCallThatEndsLetsGoOfTheGlowAndParksOnceTheLiftDecays() {
        reset()
        at(60_000); Glow.voice { Glow.VoiceLevels(0.2f, 0.8f) }; Glow.pulse(0.9f)
        for (i in 1..60) at(60_000 + i * 16L)                 // a second into the call: following the voices
        assertTrue(Glow.animating && Glow.voiceActive, "a live call keeps the glow moving")
        assertTrue(Glow.level() > Glow.EMBER + 0.5f, "speech lifts the glow (${Glow.level()})")
        // A dispose that forgets to release (the old `if (voice.active)` test) leaves it animating forever.
        for (i in 1..250) at(61_000 + i * 16L)                // four more seconds, source still attached
        assertTrue(Glow.animating, "with the source still attached the loop can never park")
        // The end of the call as VoiceStage now runs it.
        Glow.voice(null); Glow.pulse(0.7f)
        assertFalse(Glow.voiceActive)
        assertTrue(Glow.animating, "the end re-light and the voice release still move")
        for (i in 1..130) at(65_000 + i * 16L)                // ~2 s later: pulse decayed, lift released
        assertEquals(Glow.EMBER, Glow.level(), 1e-5f)
        assertFalse(Glow.animating, "once the lift decays the root's loop parks")
        assertFalse(Glow.steady)
    }

    @Test
    fun aPulseAfterAQuietSpellStartsOnItsFirstFrameNotInThePast() {
        reset()
        // The root's loop parks when nothing moves, so the clock last ran long ago when the event lands.
        at(30_000); Glow.parked()
        Glow.pulse(0.6f)
        at(40_000)
        assertEquals(Glow.EMBER + 0.6f, Glow.level(), 1e-5f, "a pulse must not be stamped with the stale clock")
        assertTrue(Glow.animating)
        Glow.tick(); at(40_016)
        assertTrue(Glow.level() > Glow.EMBER + 0.6f, "a keystroke after the quiet spell lifts too (${Glow.level()})")
        at(42_000)
        assertEquals(Glow.EMBER, Glow.level(), 1e-5f)
    }
}
