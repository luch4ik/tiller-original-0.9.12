package online.luchik.helm.state

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import kotlin.test.*

class AirConditionerTest {
    private fun state(temp: Int = 24, power: String = "off") = """{"power":"$power","mode":"cool","temp":$temp,"fan":"auto","timers":[],"readback":false}"""
    @Test fun parsingNeverInventsPowerAndCommandsKeepHardwareBounds() {
        assertEquals("unknown", parseAcSnapshot(Json.parseToJsonElement(state(power = "maybe")).jsonObject).power)
        assertFails { parseAcSnapshot(Json.parseToJsonElement(state(31)).jsonObject) }
        assertFails { AcCommand("set", temp = 15).json() }
        assertFails { AcCommand("set", mode = "turbo").json() }
        assertFails { AcCommand("off", temp = 24).json() }
        assertEquals("sync", AcCommand("sync", power = "off").json()["action"]?.jsonPrimitive?.content)
        assertNull(AcCommand("sync", power = "off").json()["temp"])
    }
    @Test fun refreshIsReadOnlyAndPendingCommandDoesNotOptimisticallyChangeState() = runBlocking {
        val commands = AtomicInteger()
        val release = CountDownLatch(1)
        LoopbackHelm { _, _, body ->
            if (body == null) 200 to state() else {
                commands.incrementAndGet()
                check(release.await(5, TimeUnit.SECONDS))
                200 to """{"ok":true,"state":${state(25)}}"""
            }
        }.use { helm ->
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val ac = AirConditionerState(helm.client, scope)
                ac.refresh()
                assertEquals(0, commands.get())
                assertTrue(ac.send(AcCommand("set", temp = 25)))
                assertFalse(ac.send(AcCommand("on")))
                assertEquals(24, ac.snapshot?.temp)
                ac.refresh() // A poll must not race an in-flight write.
                release.countDown()
                withTimeout(5_000) { while (ac.busy) delay(10) }
                assertEquals(1, commands.get())
                assertEquals(25, ac.snapshot?.temp)
                assertEquals("off", ac.snapshot?.power)
                assertContains(ac.message.orEmpty(), "remembered state")
            } finally { release.countDown(); scope.cancel() }
        }
    }
    @Test fun unconfirmedWriteRequiresRefreshAndNeverRetries() = runBlocking {
        val commands = AtomicInteger()
        LoopbackHelm { _, _, body ->
            if (body == null) 200 to state() else { commands.incrementAndGet(); 502 to """{"error":"not confirmed"}""" }
        }.use { helm ->
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val ac = AirConditionerState(helm.client, scope)
                ac.refresh(); assertTrue(ac.send(AcCommand("on")))
                withTimeout(5_000) { while (ac.busy) delay(10) }
                assertFalse(ac.send(AcCommand("on")))
                assertEquals(1, commands.get())
                assertEquals("off", ac.snapshot?.power)
                assertContains(ac.error.orEmpty(), "No automatic retry")
                ac.refresh(); assertNull(ac.error)
                assertEquals(1, commands.get())
            } finally { scope.cancel() }
        }
    }
    @Test fun unknownPowerRequiresExplicitMemoryCorrectionBeforeSending() = runBlocking {
        val commands = AtomicInteger()
        LoopbackHelm { _, _, body ->
            if (body == null) 200 to state(power = "unknown") else {
                commands.incrementAndGet()
                assertEquals("sync", body["action"]?.jsonPrimitive?.content)
                200 to """{"ok":true,"state":${state()}}"""
            }
        }.use { helm ->
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val ac = AirConditionerState(helm.client, scope)
                ac.refresh()
                for (command in listOf(AcCommand("on"), AcCommand("off"), AcCommand("set", temp = 25), AcCommand("timer", timer = "off", minutes = 30))) {
                    assertFalse(ac.send(command))
                }
                assertEquals(0, commands.get())
                assertTrue(ac.send(AcCommand("sync", power = "off")))
                withTimeout(5_000) { while (ac.busy) delay(10) }
                assertEquals(1, commands.get())
                assertEquals("off", ac.snapshot?.power)
                assertContains(ac.message.orEmpty(), "no IR command sent")
            } finally { scope.cancel() }
        }
    }
}
