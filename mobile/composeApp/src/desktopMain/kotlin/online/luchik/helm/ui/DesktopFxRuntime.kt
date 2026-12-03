package online.luchik.helm.ui

import javafx.application.Platform
import javafx.embed.swing.JFXPanel
import kotlinx.coroutines.CompletableDeferred

/** Start FX without letting JFXPanel pump a nested AWT loop inside Compose's flush. */
internal object DesktopFxRuntime {
    private val ready by lazy {
        CompletableDeferred<Unit>().also { result ->
            Thread({
                val initialized = Runnable {
                    Platform.setImplicitExit(false)
                    result.complete(Unit)
                }
                try {
                    // Platform.startup alone is insufficient: JFXPanel has its own
                    // first-use flag and still pumps AWT even with FX running.
                    // An unattached bootstrap panel initializes that bridge off EDT.
                    JFXPanel()
                    Platform.runLater(initialized)
                } catch (failure: Throwable) {
                    result.completeExceptionally(failure)
                }
            }, "tiller-javafx-startup").apply { isDaemon = true }.start()
        }
    }

    // Cancellation belongs to this viewer, not to the shared toolkit startup.
    suspend fun awaitReady() = ready.await()
}
