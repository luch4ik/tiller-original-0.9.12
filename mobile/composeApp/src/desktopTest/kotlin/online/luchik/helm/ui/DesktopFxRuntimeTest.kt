package online.luchik.helm.ui

import javafx.embed.swing.JFXPanel
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.awt.GraphicsEnvironment
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.SwingUtilities
import org.junit.Assume.assumeFalse
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DesktopFxRuntimeTest {
    @Test
    fun coldStartupSupportsConcurrentViewersWithoutNestedAwtDispatch() {
        // JavaFX (GTK glass) needs a real display: a headless runner skips instead of failing
        // (AUDIT-2026-09-20 finding 4). Under `xvfb-run` the guards pass and the test runs for real.
        // The gate is DISPLAY (what glass opens) plus an explicitly requested java.awt.headless=true —
        // not GraphicsEnvironment.isHeadless(): on a headless JDK build (no libawt_xawt, e.g. ue-g6) AWT
        // reports headless even with a live DISPLAY, and JFXPanel works there regardless (measured
        // 2026-09-20: DISPLAY=:100, isHeadless=true, test green). AWT's verdict is logged for the record.
        val display = System.getenv("DISPLAY")
        val headlessFlag = System.getProperty("java.awt.headless")
        val forcedHeadless = headlessFlag?.equals("true", ignoreCase = true) == true
        println("DesktopFxRuntimeTest: DISPLAY=${display ?: "<unset>"} java.awt.headless=${headlessFlag ?: "<unset>"} isHeadless=${GraphicsEnvironment.isHeadless()}")
        assumeFalse("JavaFX needs a display; DISPLAY is unset", display.isNullOrEmpty())
        assumeFalse("JavaFX needs a display; java.awt.headless=true was requested for this JVM", forcedHeadless)
        runBlocking {
            withTimeout(15_000) {
                List(8) { async { DesktopFxRuntime.awaitReady() } }.awaitAll()
            }
            val nestedEvent = AtomicBoolean(false)
            SwingUtilities.invokeAndWait {
                SwingUtilities.invokeLater { nestedEvent.set(true) }
                repeat(3) { JFXPanel() }
                assertFalse(nestedEvent.get(), "Panel creation must not re-enter Compose's AWT event loop")
            }
            SwingUtilities.invokeAndWait { assertTrue(nestedEvent.get()) }
        }
    }
}
