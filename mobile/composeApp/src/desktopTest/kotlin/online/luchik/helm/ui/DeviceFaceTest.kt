package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.put
import online.luchik.helm.state.HomeState
import online.luchik.helm.ui.shots.FakeHouse
import online.luchik.helm.ui.shots.House

/**
 * The device rows' honesty rules, against the loopback fake house (no real device is reachable from
 * here: the fake answers on 127.0.0.1 and refuses the gate route).
 */
class DeviceFaceTest {

    private fun withHome(house: House, block: suspend (HomeState, FakeHouse) -> Unit) = runBlocking {
        FakeHouse(house).use { fake ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val home = HomeState(fake.client, scope)
                home.open()
                block(home, fake)
            } finally {
                scope.cancel()
            }
            assertTrue(fake.gateCalls.isEmpty())
        }
    }

    private fun HomeState.faces() = devices.orEmpty().filter(::listsAsDevice).map { deviceFace(it, this) }
    private fun HomeState.face(id: String) = faces().single { it.id == id }

    @Test fun v1LiveRowsOfferTheRightControl() = withHome(House.Live) { home, _ ->
        val bedroom = home.face("devbedroom")
        val control = assertIs<DeviceControl.Switch>(bedroom.control)
        assertFalse(control.on)
        assertEquals("off", bedroom.state)
        val main = home.face("devmainlight")
        val gangs = assertIs<DeviceControl.Gangs>(main.control).gangs
        assertEquals(listOf("kitchen", "living"), gangs.map { it.label })
        assertEquals("kitchen on", main.state, "the state names what is on, never 'living off' on a key")
        assertEquals(FaceTone.Lit, main.tone)
        assertEquals("kitchen & living", main.room)
        assertIs<DeviceControl.Curtain>(home.face("devcurtainwifi").control)
    }

    @Test fun anOfflineHouseNeverOffersASwitch() = withHome(House.Offline) { home, _ ->
        val faces = home.faces()
        assertTrue(faces.isNotEmpty())
        faces.forEach { face ->
            assertEquals(DeviceControl.None, face.control, "${face.name} offers a control while offline")
            assertEquals(Reach.Offline, face.reach)
            assertEquals("offline", face.state)
        }
        assertTrue(houseSummary(faces).unreachable)
    }

    @Test fun v2RekeyIsOneBannerNotNRowErrors() = withHome(House.RekeyV2) { home, _ ->
        val lan = assertNotNull(home.lan)
        assertTrue(lan.rekeyNeeded)
        val faces = home.faces()
        assertFalse(faces.any { it.name == "Zigbee gateway" }, "the hub speaks through the banner")
        faces.forEach { face ->
            assertEquals(DeviceControl.None, face.control, "${face.name}: controllable=false must render no actuator")
            assertEquals(Reach.Unknown, face.reach, "key_rejected is unknown, never offline")
            assertTrue(face.state.startsWith("last seen"), "${face.name}: the banner says why, the row says when — ${face.state}")
        }
        val bath = home.face("devbath")
        assertEquals("last seen 11d ago", bath.state)
        assertEquals("was on: Laundry, Bathroom", bath.was, "lastKnown is shown as what it was, not as current")
        assertEquals("was off", home.face("devbedroom").was)
        assertTrue(houseSummary(faces).unreachable)
    }

    @Test fun v2LiveRendersByKindWithTheHousesGangNames() = withHome(House.LiveV2) { home, _ ->
        val main = home.face("devmainlight")
        assertEquals(listOf("Kitchen", "Living room"), assertIs<DeviceControl.Gangs>(main.control).gangs.map { it.label })
        assertEquals("Kitchen on", main.state)
        val kitchenCurtain = home.face("devkitchencurtain")
        assertEquals(listOf("open", "stop", "close"), assertIs<DeviceControl.Curtain>(kitchenCurtain.control).actions,
            "the relay curtain is driven by control, not as two raw gangs")
        assertEquals("kitchen & living", kitchenCurtain.room)
        assertEquals("stopped", kitchenCurtain.state, "both relays off")
        assertFalse(home.faces().any { it.name == "Audio" }, "IR remotes live in their own section")
        val rooms = roomGroups(home.faces()).map { it.room }
        assertEquals(listOf("kitchen & living", "bedroom", "bathroom & laundry", "curtains", "outside"), rooms)
        assertNull(home.lan?.reason)
        // Kinds the house no longer has still render (contract rule 7) — sensors in words, unknown kinds quiet.
        val door = online.luchik.helm.state.HomeDevice(
            id = "door", name = "Door Sensor", online = true, power = null, kind = "door_sensor",
            status = kotlinx.serialization.json.buildJsonObject { put("doorcontact_state", false); put("battery_percentage", 90) },
        )
        assertEquals("closed · battery 90%", deviceFace(door, home).state)
        assertEquals("sensors", deviceFace(door, home).room)
        val odd = door.copy(id = "odd", name = "Mystery", kind = "unknown", online = false, reasonText = "Not something Tiller can drive.")
        assertEquals(DeviceControl.None, deviceFace(odd, home).control)
        assertTrue(deviceFace(odd, home).state.startsWith("Not something Tiller can drive."))
    }

    @Test fun aSwitchThatDoesNotConfirmIsReportedOnItsRow() = withHome(House.Live) { home, fake ->
        val watch = ToggleWatch(home)
        fake.rejectCommands = true
        val bedroom = home.devices!!.single { it.id == "devbedroom" }
        watch.tap(bedroom, "switch_1")
        assertTrue(home.isBusy(bedroom), "the tap is in flight")
        assertTrue(home.switchOn(home.devices!!.single { it.id == "devbedroom" }, "switch_1"), "optimistic flip")
        withTimeout(10_000) { while (home.isBusy(bedroom)) delay(20) }
        watch.settle()
        val failure = assertNotNull(watch.failures["devbedroom"], "a rollback must surface on the row")
        assertFalse(failure.stillOn)
        assertFalse(home.switchOn(home.devices!!.single { it.id == "devbedroom" }, "switch_1"), "honest rollback")
        assertTrue(watch.owns(home.error), "the header does not repeat what the row says")

        fake.rejectCommands = false
        watch.tap(home.devices!!.single { it.id == "devbedroom" }, "switch_1")
        assertNull(watch.failures["devbedroom"], "a new tap clears the old failure")
        withTimeout(10_000) { while (home.isBusy(bedroom)) delay(20) }
        watch.settle()
        assertNull(watch.failures["devbedroom"], "a confirmed switch is not a failure")
    }
}
