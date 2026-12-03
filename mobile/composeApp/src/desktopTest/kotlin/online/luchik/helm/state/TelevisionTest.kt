package online.luchik.helm.state

import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import kotlin.test.*

class TelevisionTest {
    private fun state(volume: Int = 19, at: Long = nowMs(), available: Boolean = true) = """{
        "id":"samsung-tv","name":"TV Samsung","available":$available,"power":"unknown","volume":$volume,"muted":false,
        "readback":true,"observedAt":$at,"commands":[
            {"id":"volume","label":"Volume","group":"volume","value":{"type":"integer","min":0,"max":100}},
            {"id":"mute","label":"Mute","group":"volume","value":{"type":"boolean"}}]}
    """
    private fun accepted(body: JsonObject) = buildJsonObject {
        put("ok", true); put("status", "command-accepted"); put("command", body["command"]!!); put("request_id", body["request_id"]!!)
    }.toString()

    @Test fun capabilitiesRequireFreshReadbackAndExactValueTypes() {
        val snapshot = parseTvSnapshot(Json.parseToJsonElement(state()).jsonObject)
        assertEquals(listOf("volume", "mute"), snapshot.commands.map { it.id })
        assertEquals("unknown", snapshot.power)
        val volume = snapshot.commands.first()
        assertFalse(volume.accepts(JsonPrimitive(101)))
        assertFalse(volume.accepts(JsonPrimitive("20")))
        assertFalse(volume.accepts(JsonPrimitive(true)))
        assertFalse(volume.accepts(null))
        assertTrue(volume.accepts(JsonPrimitive(20)))
        assertFalse(snapshot.commands.last().accepts(JsonPrimitive("true")))
        assertFails { parseTvSnapshot(Json.parseToJsonElement(state(at = nowMs() - 121_000)).jsonObject) }
        assertFails { parseTvSnapshot(Json.parseToJsonElement(state().replace("\"readback\":true", "\"readback\":false")).jsonObject) }
    }

    @Test fun commandsUseReportedCapabilitiesAndRefreshWithoutOptimisticReadback() = runBlocking {
        val writes = AtomicInteger()
        val reads = AtomicInteger()
        val release = CountDownLatch(1)
        LoopbackHelm { path, _, body ->
            assertEquals("/api/tv", path)
            if (body == null) { reads.incrementAndGet(); 200 to state() }
            else {
                writes.incrementAndGet()
                UUID.fromString(body["request_id"]!!.jsonPrimitive.content)
                assertEquals("volume", body["command"]!!.jsonPrimitive.content)
                assertEquals(22, body["value"]!!.jsonPrimitive.int)
                check(release.await(5, TimeUnit.SECONDS))
                200 to accepted(body)
            }
        }.use { helm ->
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val tv = TelevisionState(helm.client, scope)
                tv.refresh()
                assertEquals(0, writes.get())
                assertFalse(tv.send("power"))
                assertFalse(tv.send("volume", JsonPrimitive(101)))
                assertTrue(tv.send("volume", JsonPrimitive(22)))
                assertFalse(tv.send("mute", JsonPrimitive(true)))
                assertEquals(19, tv.snapshot?.volume)
                tv.refresh(); assertEquals(1, reads.get())
                release.countDown()
                withTimeout(5_000) { while (tv.busy) delay(10) }
                assertEquals(2, reads.get()); assertEquals(1, writes.get())
                // Acceptance is not evidence that the TV has changed to the requested level.
                assertEquals(19, tv.snapshot?.volume)
                assertNull(tv.error)
            } finally { release.countDown(); scope.cancel() }
        }
    }

    @Test fun unconfirmedCommandsNeverRetryAndDisableOldControlsUntilRefresh() = runBlocking {
        val writes = AtomicInteger()
        LoopbackHelm { _, _, body ->
            if (body == null) 200 to state() else { writes.incrementAndGet(); 502 to """{"error":"unconfirmed"}""" }
        }.use { helm ->
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            try {
                val tv = TelevisionState(helm.client, scope)
                tv.refresh(); assertTrue(tv.send("mute", JsonPrimitive(true)))
                withTimeout(5_000) { while (tv.busy) delay(10) }
                assertEquals(false, tv.snapshot?.muted)
                assertFalse(tv.send("mute", JsonPrimitive(true)))
                assertEquals(1, writes.get())
                assertContains(tv.error.orEmpty(), "No automatic retry")
                tv.refresh(); assertNull(tv.error)
                assertEquals(1, writes.get())
            } finally { scope.cancel() }
        }
    }
}
