package online.luchik.helm.preview

import android.net.Uri
import android.os.Bundle
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalTextToolbar
import androidx.compose.ui.platform.TextToolbar
import androidx.compose.ui.platform.TextToolbarStatus
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import online.luchik.helm.AppContext
import online.luchik.helm.HostSurfaces
import online.luchik.helm.Storage
import online.luchik.helm.ui.CarScale
import online.luchik.helm.ui.LocalSheetHost
import online.luchik.helm.ui.SheetHost
import online.luchik.helm.ui.TillerApp

/**
 * QA only (`-PtillerCarPreview=true -PtillerCandidate=true`, never published): hosts the same Compose
 * tree TillerCarActivity draws — TillerApp under SheetHost.Car, the car's own visibility flow, no
 * text-selection toolbar — in an ordinary full-screen activity, so the car UI runs on the tiller-car
 * emulator at head-unit sizes. Only a head unit can host the real projection activity, and the DHU
 * gets no video from Android Auto 18.1. The projection-SDK pieces (car keyboard, car mic) are not
 * here; everything Tiller itself draws in the car is.
 *
 * Pairs only with a helm on this machine or the emulator's host loopback (a mock helm,
 * mobile/ui-tests/setup/car-mock-helm.mjs): taps here must never reach a real house or gate.
 */
class CarPreviewActivity : ComponentActivity() {
    private val http = HttpClient(OkHttp)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AppContext.app = applicationContext
        intent.getStringExtra(EXTRA_URL)?.let { url ->
            val host = Uri.parse(url).host
            if (host !in LOCAL_HOSTS) {
                Log.e(TAG, "Refusing to pair the car preview with $host: local mock helms only")
                finish()
                return
            }
            Storage.put("url", url)
            Storage.put("token", PREVIEW_TOKEN)
            Storage.put("threadId", "")
        }
        // The car's projected surface has no system bars: give the preview the same full canvas.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
        setContent {
            CompositionLocalProvider(
                LocalSheetHost provides SheetHost.Car,
                LocalTextToolbar provides NoTextToolbar,
            ) {
                CarScale { TillerApp(http, visibility = HostSurfaces.car) }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        HostSurfaces.carVisible(true)
    }

    override fun onStop() {
        HostSurfaces.carVisible(false)
        super.onStop()
    }

    override fun onDestroy() {
        http.close()
        super.onDestroy()
    }

    private object NoTextToolbar : TextToolbar {
        override val status: TextToolbarStatus get() = TextToolbarStatus.Hidden
        override fun showMenu(rect: Rect, onCopyRequested: (() -> Unit)?, onPasteRequested: (() -> Unit)?, onCutRequested: (() -> Unit)?, onSelectAllRequested: (() -> Unit)?) {}
        override fun hide() {}
    }

    private companion object {
        const val TAG = "TillerCarPreview"
        const val EXTRA_URL = "url"
        /** A session-shaped token, so TillerApp restores without an enrollment exchange. */
        const val PREVIEW_TOKEN = "ts1.car-preview"
        /** The emulator reaches the host's loopback as 10.0.2.2. */
        val LOCAL_HOSTS = setOf("10.0.2.2", "127.0.0.1", "localhost")
    }
}
