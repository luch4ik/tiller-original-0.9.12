package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import online.luchik.helm.ui.shots.Shots
import online.luchik.helm.ui.shots.Stage
import online.luchik.helm.ui.shots.Viewport

/**
 * The gate opens only after a full hold and a release in place. Driven through real pointer events
 * against a fake `onOpen` — nothing here can reach the helm, let alone PalGate.
 */
class GateHoldTest {
    private val strip = Viewport(412, 120, 2.625f)

    private fun hold(block: suspend Stage.(opened: List<String>) -> Unit) {
        val opened = mutableListOf<String>()
        Shots.onUiThread {
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                Stage(strip, SheetHost.Modal, scope) {
                    GateHoldRow("btzet", gateState = null, onOpen = { opened += it }, holdMillis = 900)
                }.use { stage ->
                    stage.settle(100)
                    stage.block(opened)
                }
            } finally {
                scope.cancel()
            }
        }
    }

    @Test fun aShortPressExplainsAndOpensNothing() = hold { opened ->
        press(150f, 40f)
        advance(400)
        release(150f, 40f)
        advance(200)
        assertEquals(emptyList(), opened)
    }

    @Test fun aFullHoldOpensOnReleaseExactlyOnce() = hold { opened ->
        press(150f, 40f)
        advance(1_100)
        assertEquals(emptyList(), opened, "armed, but the gate waits for the finger to lift (WCAG 2.5.2)")
        release(150f, 40f)
        advance(200)
        assertEquals(listOf("btzet"), opened)
    }

    @Test fun slidingAwayAfterTheFillCancels() = hold { opened ->
        press(150f, 40f)
        advance(1_100)
        move(230f, 40f)
        advance(50)
        release(230f, 40f)
        advance(200)
        assertEquals(emptyList(), opened, "leaving the touch slop is the abort")
    }

    @Test fun aScrollNeverOpens() = hold { opened ->
        press(150f, 40f)
        advance(200)
        move(150f, 90f)
        advance(1_000)
        release(150f, 90f)
        advance(200)
        assertEquals(emptyList(), opened)
    }
}
