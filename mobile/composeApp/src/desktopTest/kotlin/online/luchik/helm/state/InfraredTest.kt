package online.luchik.helm.state

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.*

class InfraredTest {
    private val audio = InfraredRemote("000000000000000000000b", "Audio", "audio", true, listOf("volup", "voldown", "mute"))
    private fun snapshot(observedAt: Long = nowMs()) = """{"observedAt":$observedAt,"remotes":[{"id":"${audio.id}","name":"Audio","kind":"audio","available":true,"keys":["volup","voldown","mute"]}]}"""

    @Test fun volumeButtonsUseOnlyKnownLearnedKeys() {
        assertEquals(listOf("voldown", "mute", "volup"), infraredControls(audio).map { it.key })
        assertEquals(listOf("mute"), infraredControls(audio.copy(keys = listOf("mute"))).map { it.key })
        assertEquals(listOf("volume-", "volume+"), infraredControls(audio.copy(keys = listOf("volume+", "volume-"))).map { it.key })
    }

    @Test fun acPresetsKeepTheirExactNamesAndDoNotInventTemperatureState() {
        val ac = audio.copy(kind = "ac", keys = listOf("cool_24_auto", "off"))
        assertEquals(listOf("cool 24 auto", "off"), infraredControls(ac).map { it.label })
        assertEquals(ac.keys, infraredControls(ac).map { it.key })
        assertTrue(infraredControls(ac.copy(keys = emptyList())).isEmpty())
    }

    @Test fun televisionIncludesAllLearnedKeysWithoutInventingButtons() {
        val keys = listOf("power", "up", "ok", "source", "channel+", "play_pause", "custom_key")
        val controls = infraredControls(audio.copy(kind = "tv", keys = keys))
        assertEquals(keys.toSet(), controls.map { it.key }.toSet())
        assertEquals("Power toggle", controls.first { it.key == "power" }.label)
        assertEquals("Navigation", controls.first { it.key == "ok" }.group)
        assertEquals("Other learned controls", controls.first { it.key == "custom_key" }.group)
        assertTrue(infraredControls(audio.copy(kind = "tv", keys = emptyList())).isEmpty())
    }

    @Test fun duplicateTapsAreBlockedWithoutChangingAnyReportedRoomState() = runBlocking {
        val commands = AtomicInteger()
        val release = CountDownLatch(1)
        LoopbackHelm { _, _, params ->
            if (params == null) 200 to snapshot() else {
                commands.incrementAndGet()
                check(release.await(5, TimeUnit.SECONDS))
                200 to buildJsonObject {
                    put("ok", true); put("device_id", audio.id); put("key", "volup"); put("status", "command-accepted")
                }.toString()
            }
        }.use { helm ->
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val state = InfraredState(helm.client, scope)
                state.refresh()
                assertTrue(state.send(audio, "volup"))
                assertFalse(state.send(audio, "volup"))
                assertFalse(state.send(audio, "not_learned"))
                release.countDown()
                withTimeout(5_000) { while (state.isBusy(audio)) delay(10) }
                assertEquals(1, commands.get())
                assertContains(state.messages[audio.id].orEmpty(), "no physical readback")
                assertEquals(audio.keys, state.remotes!!.single().keys)
            } finally { release.countDown(); scope.cancel() }
        }
    }

    @Test fun failedDeliveryIsNotRetriedAndStaleCapabilitiesCannotSend() = runBlocking {
        val commands = AtomicInteger()
        var stale = false
        LoopbackHelm { _, _, params ->
            if (params == null) 200 to if (stale) snapshot(1) else snapshot()
            else { commands.incrementAndGet(); 502 to """{"error":"unknown physical state"}""" }
        }.use { helm ->
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val state = InfraredState(helm.client, scope)
                state.refresh()
                assertTrue(state.send(audio, "volup"))
                withTimeout(5_000) { while (state.isBusy(audio)) delay(10) }
                assertEquals(1, commands.get())
                assertContains(state.messages[audio.id].orEmpty(), "No automatic retry")
                stale = true
                state.refresh()
                assertNotNull(state.error)
                assertFalse(state.send(audio, "volup"))
            } finally { scope.cancel() }
        }
    }
}
