package online.luchik.helm.ui

import android.annotation.SuppressLint
import android.net.Uri
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlinx.coroutines.CancellationException

/**
 * A full-screen window over everything (the drawer included) holding a WebView on the helm's own
 * page. The page keeps its bar — close, status, Keys, View only — so this adds only what a frame
 * needs: fetching the ticketed link, a failure with Retry, and treating the page leaving as a close.
 */
@Composable
actual fun LaptopScreenViewer(link: suspend () -> String, onClose: () -> Unit) {
    if (LocalSheetHost.current == SheetHost.Car) {
        // The car display cannot open a dialog window (window type 2030 vs
        // LayoutParams 2); the same page draws inline as the top root node.
        LaptopScreenBody(link, onClose)
        return
    }
    Dialog(
        onDismissRequest = onClose,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
            dismissOnClickOutside = false,
        ),
    ) {
        // Fully phone-sized: the dialog's own window goes edge-to-edge and the
        // system bars hide (sticky immersive — swipe reveals them over the
        // screen). Without this the viewer sat inset by the status/navigation
        // bars, which on a VNC screen is dead space. Only the dialog window
        // asks for this, so the activity's bars return with the activity.
        // The compat calls matter: Window.setDecorFitsSystemWindows and
        // Window.getInsetsController are API 30, and minSdk is 26.
        val view = LocalView.current
        val window = (view.parent as? DialogWindowProvider)?.window
        DisposableEffect(window, view) {
            window ?: return@DisposableEffect onDispose { }
            WindowCompat.setDecorFitsSystemWindows(window, false)
            val controller = WindowCompat.getInsetsController(window, view)
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
            onDispose { controller.show(WindowInsetsCompat.Type.systemBars()) }
        }
        LaptopScreenBody(link, onClose)
    }
}

@Composable
private fun LaptopScreenBody(link: suspend () -> String, onClose: () -> Unit) {
    var attempt by remember { mutableIntStateOf(0) }
    var url by remember { mutableStateOf<String?>(null) }
    var problem by remember { mutableStateOf<String?>(null) }
    var web by remember { mutableStateOf<WebView?>(null) }
    // The car has no usable host keyboard for a VNC screen; the phone's own
    // IME is better, so the in-app keyboard starts open only in the car.
    val carHost = LocalSheetHost.current == SheetHost.Car
    var keysOpen by remember { mutableStateOf(carHost) }
    LaunchedEffect(attempt) {
        url = null
        problem = null
        try {
            url = link()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            problem = error.message ?: tr("Laptop screen unavailable")
        }
    }
    Box(
        Modifier.fillMaxSize().background(Color.Black).imePadding(),
        contentAlignment = Alignment.Center,
    ) {
        val ready = url
        val failure = problem
        when {
            ready != null -> Column(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    key(ready) { ScreenPage(ready, onClose) { web = it } }
                }
                Row(
                    Modifier.fillMaxWidth().background(Color.Black).padding(horizontal = 8.dp, vertical = 2.dp),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        Modifier.heightIn(min = 44.dp).pressable(haptic = false) { keysOpen = !keysOpen }.padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        StrokeIcon(Glyph.Keyboard, if (keysOpen) Palette.Accent else Palette.TextFaint, 18.dp)
                        Text(
                            tr("Keyboard"),
                            color = if (keysOpen) Palette.Accent else Palette.TextFaint,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
                if (keysOpen) LaptopKeyboard(web)
            }
            failure != null -> Column(
                Modifier.widthIn(max = 420.dp).padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(tr("Laptop screen unavailable"), style = MaterialTheme.typography.titleMedium, color = Palette.Text)
                Text(failure, style = MaterialTheme.typography.bodyMedium, color = Palette.TextFaint)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = { attempt++ }, modifier = Modifier.heightIn(min = 48.dp)) { Text(tr("Retry")) }
                    TextButton(onClick = onClose, modifier = Modifier.heightIn(min = 48.dp)) { Text(tr("Close")) }
                }
            }
            else -> Row(verticalAlignment = Alignment.CenterVertically) {
                RunSpinner(size = 14.dp, color = Palette.Mauve, strokeWidth = 2.dp)
                Spacer(Modifier.width(10.dp))
                Text(tr("opening laptop screen…"), style = MaterialTheme.typography.bodyMedium, color = Palette.TextFaint)
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun ScreenPage(url: String, onLeave: () -> Unit, onWeb: (WebView?) -> Unit) {
    val leave by rememberUpdatedState(onLeave)
    val reportWeb by rememberUpdatedState(onWeb)
    val page = remember(url) { Uri.parse(url) }
    var web by remember { mutableStateOf<WebView?>(null) }
    // Tearing the view down closes the socket; the laptop stops wayvnc once nobody watches.
    DisposableEffect(url) {
        onDispose {
            web?.run { stopLoading(); destroy() }
            web = null
            reportWeb(null)
        }
    }
    AndroidView(
        factory = { context ->
            WebView(context).apply {
                web = this
                reportWeb(this)
                // AndroidView leaves a View's height as wrap-content, and a wrap-content WebView
                // sizes its viewport to the page: the page's `height: 100%` then resolves to 0
                // and the whole screen, bar included, is clipped away (black on 2026-11-05).
                layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                setBackgroundColor(android.graphics.Color.BLACK)
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.setSupportZoom(false)
                webViewClient = object : WebViewClient() {
                    // The page's ✕ leaves (`location.replace('/')`, it has no history to go back
                    // to): that is this frame closing, not the helm's web app loading inside it.
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                        if (!request.isForMainFrame) return false
                        val target = request.url
                        if (target.host == page.host && target.path == page.path) return false
                        leave()
                        return true
                    }
                }
                loadUrl(url)
            }
        },
        modifier = Modifier.fillMaxSize().semantics { contentDescription = "Laptop screen" },
    )
}
