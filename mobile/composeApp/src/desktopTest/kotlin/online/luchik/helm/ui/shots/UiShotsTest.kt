package online.luchik.helm.ui.shots

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlin.test.Test
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import online.luchik.helm.Storage
import online.luchik.helm.state.HelmSession
import online.luchik.helm.ui.AssistantGateControls
import online.luchik.helm.ui.ChatScreen
import online.luchik.helm.ui.FocusedDeviceControls
import online.luchik.helm.ui.GateHoldRow
import online.luchik.helm.ui.GateScreen
import online.luchik.helm.ui.HomeSheet
import online.luchik.helm.ui.SheetHost

/**
 * Before/after captures of the device and gate surfaces, phone and car, against [FakeHouse].
 *
 *     TILLER_UI_SHOTS=$PWD/../artifacts/l1128-ui/after ./gradlew :composeApp:desktopTest \
 *         --tests 'online.luchik.helm.ui.shots.UiShotsTest' --rerun
 *
 * Without TILLER_UI_SHOTS every test returns at once, so the normal suite pays nothing.
 */
class UiShotsTest {

    private fun capture(
        name: String,
        viewport: Viewport,
        host: SheetHost,
        house: House = House.Live,
        settleMs: Long = 2_200,
        prepare: suspend Stage.(HelmSession, FakeHouse) -> Unit = { _, _ -> },
        content: @Composable (HelmSession, FakeHouse) -> Unit,
    ) {
        if (!Shots.enabled) return
        // A thread restored from storage would replace the empty-chat hero.
        Storage.put("threadId", "")
        FakeHouse(house).use { fake ->
            Shots.onUiThread {
                val scope = CoroutineScope(coroutineContext + SupervisorJob())
                val session = HelmSession(fake.client, scope)
                try {
                    Stage(viewport, host, scope) { content(session, fake) }.use { stage ->
                        stage.settle(300)
                        stage.prepare(session, fake)
                        Shots.write(name, stage.settle(settleMs))
                    }
                } finally {
                    session.close()
                    scope.cancel()
                }
            }
            assertTrue(fake.gateCalls.isEmpty(), "$name: a capture asked the helm to open a gate")
        }
    }

    private val tallPhone = Viewport(412, 2300, 2.625f)

    @Test fun homeSheetPhone() {
        capture("home-phone-live", Phone, SheetHost.Modal) { s, _ -> HomeSheet(s) {} }
        capture("home-phone-live-full", tallPhone, SheetHost.Pane) { s, _ -> HomeSheet(s) {} }
        capture("home-phone-offline", Phone, SheetHost.Modal, House.Offline) { s, _ -> HomeSheet(s) {} }
        capture("home-phone-offline-full", tallPhone, SheetHost.Pane, House.Offline) { s, _ -> HomeSheet(s) {} }
        capture("home-phone-loading", Phone, SheetHost.Modal, House.Loading, settleMs = 900) { s, _ -> HomeSheet(s) {} }
        capture("home-phone-empty", Phone, SheetHost.Modal, House.Empty) { s, _ -> HomeSheet(s) {} }
    }

    @Test fun homeSheetToggle() {
        // Mid-flight: the optimistic flip while the command is on the wire.
        capture("home-phone-toggle-pending", Phone, SheetHost.Modal, settleMs = 400, prepare = { s, fake ->
            fake.commandDelayMs = 4_000
            s.home.devices?.firstOrNull { it.id == "devbedroom" }?.let { s.home.toggle(it) }
        }) { s, _ -> HomeSheet(s) {} }
        // The switch never confirms: honest rollback and the reason.
        capture("home-phone-toggle-rollback", Phone, SheetHost.Modal, settleMs = 2_500, prepare = { s, fake ->
            fake.rejectCommands = true
            s.home.devices?.firstOrNull { it.id == "devbedroom" }?.let { s.home.toggle(it) }
        }) { s, _ -> HomeSheet(s) {} }
    }

    @Test fun homeSheetV2() {
        capture("home-phone-v2-live", Phone, SheetHost.Modal, House.LiveV2) { s, _ -> HomeSheet(s) {} }
        capture("home-phone-v2-live-full", tallPhone, SheetHost.Pane, House.LiveV2) { s, _ -> HomeSheet(s) {} }
        capture("home-phone-v2-rekey", Phone, SheetHost.Modal, House.RekeyV2) { s, _ -> HomeSheet(s) {} }
        capture("home-phone-v2-rekey-full", tallPhone, SheetHost.Pane, House.RekeyV2) { s, _ -> HomeSheet(s) {} }
        capture("home-car-v2-live", Car, SheetHost.Car, House.LiveV2) { s, _ -> HomeSheet(s) {} }
        capture("home-car-v2-rekey", Car, SheetHost.Car, House.RekeyV2) { s, _ -> HomeSheet(s) {} }
        capture("focused-curtains-phone-v2", Phone, SheetHost.Modal, House.LiveV2) { s, _ -> FocusedDeviceControls(s, "curtains") {} }
        capture("focused-curtains-phone-v2-rekey", Phone, SheetHost.Modal, House.RekeyV2) { s, _ -> FocusedDeviceControls(s, "curtains") {} }
        capture("focused-ac-phone-v2-stale", Phone, SheetHost.Modal, House.RekeyV2) { s, _ -> FocusedDeviceControls(s, "ac") {} }
        capture("focused-ac-car-v2-stale", Car, SheetHost.Car, House.RekeyV2) { s, _ -> FocusedDeviceControls(s, "ac") {} }
    }

    /** The bridge never answers: placeholders for the first seconds, then words and a reason — never endless bars. */
    @Test fun homeSheetSlowBridge() {
        capture("home-phone-loading-slow", Phone, SheetHost.Modal, House.Loading, settleMs = 5_200) { s, _ -> HomeSheet(s) {} }
    }

    /** The hold, frame by frame, then every answer the helm can give — on a fake onOpen, never the helm. */
    @Test fun gateHoldStrip() {
        if (!Shots.enabled) return
        val strip = Viewport(412, 92, 2.625f)
        Shots.onUiThread {
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                Stage(strip, SheetHost.Modal, scope) {
                    Box(Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
                        GateHoldRow("btzet", gateState = null, onOpen = {}, holdMillis = 900)
                    }
                }.use { stage ->
                    Shots.write("gate-strip-0-idle", stage.settle(120))
                    stage.press(150f, 40f)
                    Shots.write("gate-strip-1-third", stage.advance(300))
                    Shots.write("gate-strip-2-two-thirds", stage.advance(300))
                    // The fill ends at 900 ms; let the words finish their 140 ms cross-fade before the frame.
                    stage.advance(400)
                    Shots.write("gate-strip-3-armed", stage.advance(200))
                    stage.move(260f, 40f)
                    stage.release(260f, 40f)
                    Shots.write("gate-strip-4-slid-away", stage.advance(120))
                    stage.press(150f, 40f)
                    stage.advance(250)
                    stage.release(150f, 40f)
                    Shots.write("gate-strip-5-too-short", stage.advance(400))
                }
                Stage(Viewport(412, 330, 2.625f), SheetHost.Modal, scope) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        GateHoldRow("btzet", gateState = "opening", onOpen = {})
                        GateHoldRow("shlomi", gateState = "sent · Gate B gate", onOpen = {})
                        GateHoldRow("trio", gateState = "palgate: device busy", onOpen = {})
                        GateHoldRow("btzet", gateState = "opening", onOpen = {}, mine = false)
                    }
                }.use { stage -> Shots.write("gate-states", stage.settle(600)) }
            } finally {
                scope.cancel()
            }
        }
    }

    @Test fun homeSheetCar() {
        capture("home-car-live", Car, SheetHost.Car) { s, _ -> HomeSheet(s) {} }
        capture("home-car-offline", Car, SheetHost.Car, House.Offline) { s, _ -> HomeSheet(s) {} }
    }

    @Test fun focusedControls() {
        capture("focused-ac-phone", Phone, SheetHost.Modal) { s, _ -> FocusedDeviceControls(s, "ac") {} }
        capture("focused-ac-phone-full", tallPhone, SheetHost.Pane) { s, _ -> FocusedDeviceControls(s, "ac") {} }
        capture("focused-ac-phone-unknown", Phone, SheetHost.Modal, House.Offline) { s, _ -> FocusedDeviceControls(s, "ac") {} }
        capture("focused-curtains-phone", Phone, SheetHost.Modal) { s, _ -> FocusedDeviceControls(s, "curtains") {} }
        capture("focused-ac-car", Car, SheetHost.Car) { s, _ -> FocusedDeviceControls(s, "ac") {} }
        capture("focused-curtains-car", Car, SheetHost.Car) { s, _ -> FocusedDeviceControls(s, "curtains") {} }
    }

    @Test fun gateSurfaces() {
        capture("chat-hero-phone", Phone, SheetHost.Modal) { s, _ ->
            ChatScreen(s, TextFieldState(), onMenu = {}, onOpenSheet = {}, onItemMenu = {})
        }
        capture("chat-hero-car", Car, SheetHost.Car) { s, _ ->
            ChatScreen(s, TextFieldState(), onMenu = {}, onOpenSheet = {}, onItemMenu = {})
        }
        capture("assistant-gate-phone", Phone, SheetHost.Modal) { s, _ -> AssistantGateControls(s) {} }
        capture("assistant-gate-car", Car, SheetHost.Car) { s, _ -> AssistantGateControls(s) {} }
        capture("pairing-phone", Phone, SheetHost.Modal) { _, fake -> GateScreen(fake.helm.http) {} }
    }
}
