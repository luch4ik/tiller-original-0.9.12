package online.luchik.helm.state

import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmClient
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class HomeLiveStateTest {
    private class House : AutoCloseable {
        val states = ConcurrentHashMap<String, Boolean>().apply { put("first", false); put("second", false) }
        val commands = AtomicInteger()
        val blocked = CountDownLatch(1)
        var holdFirst = false
        var failCommand = false
        var snapshotShadow = false
        var offline = false
        var omitObservation = false
        var v2 = false
        val observedAt = nowMs() - 5_000
        private val executor = Executors.newCachedThreadPool()
        private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        private val http = HttpClient(OkHttp)

        init {
            org.junit.Assume.assumeTrue(System.getenv("XDG_CONFIG_HOME").orEmpty().contains("test-xdg"))
            server.executor = executor
            server.createContext("/api/") { exchange ->
                var status = 200
                val route = exchange.requestURI.path
                val body = when {
                    route == "/api/tuya/devices" -> buildJsonObject {
                        if (!omitObservation) put("observedAt", observedAt)
                        put("devices", buildJsonArray {
                            for (deviceId in listOf("first", "second")) add(buildJsonObject {
                                put("id", deviceId); put("name", deviceId); put("online", !offline)
                                put("category", "kg"); put("power", "off")
                                put("status", buildJsonObject { put("switch_1", false) })
                                if (v2 && deviceId == "first") {
                                    put("reasonText", "Re-pair detected")
                                    put("controllable", false)
                                    put("gangs", buildJsonArray { add(buildJsonObject { put("code", "switch_1"); put("name", "Kitchen") }) })
                                }
                            })
                        })
                    }
                    route == "/api/tuya/events" -> buildJsonObject {
                        put("events", buildJsonArray {}); put("cursor", 0)
                    }
                    route == "/api/tuya/command" -> {
                        commands.incrementAndGet()
                        val command = Json.parseToJsonElement(exchange.requestBody.readBytes().decodeToString()).jsonObject
                        val deviceId = command.getValue("device_id").jsonPrimitive.content
                        if (holdFirst && deviceId == "first") check(blocked.await(5, TimeUnit.SECONDS))
                        if (failCommand) {
                            status = 503
                            buildJsonObject { put("error", "command unavailable") }
                        } else {
                            states[deviceId] = command.getValue("value").jsonPrimitive.boolean
                            buildJsonObject { put("ok", true) }
                        }
                    }
                    route.startsWith("/api/tuya/shadow/") -> buildJsonObject {
                        put("via", if (snapshotShadow) "snapshot" else "lan")
                        put("status", buildJsonObject { put("switch_1", states[route.substringAfterLast('/')] == true) })
                    }
                    else -> { status = 404; JsonObject(emptyMap()) }
                }.toString().toByteArray()
                exchange.responseHeaders.set("content-type", "application/json")
                exchange.sendResponseHeaders(status, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
            server.start()
        }

        fun home(scope: CoroutineScope) = HomeState(HelmClient(http, "http://127.0.0.1:${server.address.port}", "fixture"), scope)

        override fun close() {
            blocked.countDown()
            http.close()
            server.stop(0)
            executor.shutdownNow()
        }
    }

    private fun HomeState.device(deviceId: String) = devices!!.first { it.id == deviceId }
    private suspend fun settled(home: HomeState, deviceId: String) = withTimeout(5_000) {
        while (home.isBusy(home.device(deviceId))) delay(10)
    }
    private fun report(deviceId: String, value: Boolean, timestamp: Long, kind: String = "report") = buildJsonObject {
        put("cursor", timestamp)
        put("events", buildJsonArray { add(buildJsonObject {
            put("id", timestamp); put("ts", timestamp); put("deviceId", deviceId)
            put("code", "switch_1"); put("value", value); put("kind", kind); put("key", "$deviceId:$timestamp")
        }) })
    }

    @Test fun missingObservationDoesNotBecomeAFreshSnapshot() = runBlocking {
        House().use { house ->
            house.omitObservation = true
            val home = house.home(this)
            home.open()
            assertTrue(home.error.orEmpty().contains("No home observation timestamp"))
            assertEquals(0, house.commands.get())
        }
    }

    @Test fun reportsUpdateTilesWithoutReorderingAndOldReportsCannotUndoThem() = runBlocking {
        House().use { house ->
            val home = house.home(this); home.open()
            val timestamp = nowMs() - 100
            home.applyEvents(report("second", true, timestamp, "command"))
            assertFalse(home.switchOn(home.device("second"), "switch_1"))
            home.applyEvents(report("second", true, timestamp))
            assertTrue(home.switchOn(home.device("second"), "switch_1"))
            home.applyEvents(report("second", false, timestamp - 100))
            assertTrue(home.switchOn(home.device("second"), "switch_1"))
            assertEquals(listOf("first", "second"), home.devices!!.map { it.id })
            home.open()
            assertTrue(home.switchOn(home.device("second"), "switch_1"))
        }
    }

    @Test fun feedbackIsImmediateAndOnlyThePendingDeviceIsLocked() = runBlocking {
        House().use { house ->
            house.holdFirst = true
            val home = house.home(this); home.open()
            home.toggle(home.device("first"))
            assertTrue(home.switchOn(home.device("first"), "switch_1"))
            assertTrue(home.isBusy(home.device("first")))
            home.toggle(home.device("first"))
            home.toggle(home.device("second"))
            settled(home, "second")
            assertTrue(home.isBusy(home.device("first")))
            assertTrue(home.switchOn(home.device("second"), "switch_1"))
            house.blocked.countDown(); settled(home, "first")
            assertEquals(2, house.commands.get())
            assertEquals(listOf("first", "second"), home.devices!!.map { it.id })
            home.open()
            assertTrue(home.switchOn(home.device("first"), "switch_1"))
        }
    }

    @Test fun failedCommandRollsBackAndIsNotReplayed() = runBlocking {
        House().use { house ->
            house.failCommand = true
            val home = house.home(this); home.open(); home.toggle(home.device("first"))
            settled(home, "first")
            assertFalse(home.switchOn(home.device("first"), "switch_1"))
            assertEquals(1, house.commands.get())
            assertNotNull(home.error)
            assertTrue(home.stale)
        }
    }

    @Test fun cachedShadowNeverCountsAsPhysicalConfirmation() = runBlocking {
        House().use { house ->
            house.snapshotShadow = true
            val home = house.home(this); home.open(); home.toggle(home.device("first"))
            settled(home, "first")
            assertFalse(home.switchOn(home.device("first"), "switch_1"))
            assertTrue(home.error!!.contains("snapshot"))
            assertEquals(1, house.commands.get())
        }
    }

    @Test fun v2RowsCarryReasonGangsAndNoActuatorsWhereThereIsNoRoute() = runBlocking {
        House().use { house ->
            house.v2 = true
            val home = house.home(this); home.open()
            val first = home.device("first")
            assertEquals("Re-pair detected", first.reasonText)
            assertEquals(false, first.controllable)
            assertEquals("kitchen", home.switchLabel(first, "switch_1"))
            home.toggle(first)
            assertEquals(0, house.commands.get())          // no LAN route: no command, no rollback
            assertTrue(home.device("second").controllable != false) // a v1-shaped row (null) keeps v1 behaviour
        }
    }

    @Test fun offlineDeviceCannotSendACommand() = runBlocking {
        House().use { house ->
            house.offline = true
            val home = house.home(this); home.open(); home.toggle(home.device("first"))
            assertFalse(home.isBusy(home.device("first")))
            assertEquals(0, house.commands.get())
        }
    }
}
