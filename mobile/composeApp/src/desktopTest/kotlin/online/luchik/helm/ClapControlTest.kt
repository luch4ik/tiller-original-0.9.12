package online.luchik.helm

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import online.luchik.helm.state.HomeDevice
import online.luchik.helm.state.HomeSnapshot
import kotlin.test.*

class ClapControlTest {
    private fun quiet(detector: DoubleClapDetector, frames: Int = 10) = repeat(frames) { assertFalse(detector.sample(.004f, .01f)) }
    private fun clap(detector: DoubleClapDetector): Boolean {
        assertFalse(detector.sample(.12f, .8f))
        return detector.sample(.004f, .01f)
    }

    @Test fun twoSharpClapsTriggerOnceWithCooldown() {
        val detector = DoubleClapDetector()
        quiet(detector)
        assertFalse(clap(detector))
        quiet(detector)
        assertTrue(clap(detector))
        quiet(detector)
        assertFalse(clap(detector))
        quiet(detector)
        assertFalse(clap(detector))
    }

    @Test fun oneClapAndSlowPairsNeverTrigger() {
        val detector = DoubleClapDetector()
        quiet(detector)
        assertFalse(clap(detector))
        quiet(detector, 55)
        assertFalse(clap(detector))
    }

    @Test fun sustainedSpeechAndLowCrestBurstsAreRejected() {
        val detector = DoubleClapDetector()
        repeat(3) {
            quiet(detector)
            repeat(15) { assertFalse(detector.sample(.2f, .65f)) }
            quiet(detector)
            assertFalse(detector.sample(.18f, .25f))
            quiet(detector)
        }
    }

    @Test fun pcmSilenceAndMalformedInputAreSafe() {
        val detector = DoubleClapDetector()
        repeat(50) { assertFalse(detector.process(ShortArray(320))) }
        assertFailsWith<IllegalArgumentException> { detector.process(shortArrayOf()) }
        assertFailsWith<IllegalArgumentException> { detector.sample(Float.NaN, .5f) }
    }

    private val device = HomeDevice("abcdef12345678901234", "Living room lights", true, "on", JsonObject(mapOf("switch_1" to JsonPrimitive(true), "switch_backlight" to JsonPrimitive(true))), "kg")
    private val snapshot = HomeSnapshot(listOf(device), 100_000, false)
    private val selected get() = clapLightChoices(snapshot)

    @Test fun onlyExplicitRealPowerCircuitsAreEligible() {
        assertEquals(listOf("switch_1"), selected.map { it.code })
        assertEquals(selected, clapOffTargets(selected, snapshot, 100_005))
        assertTrue(clapLightChoices(snapshot.copy(devices = listOf(device.copy(name = "Garage gate")))).isEmpty())
        assertTrue(clapLightChoices(snapshot.copy(devices = listOf(device.copy(category = "clkg")))).isEmpty())
    }

    @Test fun staleOfflineAndTamperedSelectionsSendNothing() {
        assertFails { clapOffTargets(selected, snapshot.copy(stale = true), 100_005) }
        assertFails { clapOffTargets(selected, snapshot, 140_005) }
        assertFails { clapOffTargets(selected, snapshot.copy(devices = listOf(device.copy(online = false))), 100_005) }
        assertFails { clapOffTargets(listOf(selected.single().copy(code = "control")), snapshot, 100_005) }
        assertFails { clapOffTargets(selected + selected, snapshot, 100_005) }
    }

    @Test fun lightsAlreadyOffAreNotToggledOn() {
        val off = snapshot.copy(devices = listOf(device.copy(status = JsonObject(mapOf("switch_1" to JsonPrimitive(false))))))
        assertTrue(clapOffTargets(selected, off, 100_005).isEmpty())
    }
}
