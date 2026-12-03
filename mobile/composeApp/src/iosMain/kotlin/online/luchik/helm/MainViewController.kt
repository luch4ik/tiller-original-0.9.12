package online.luchik.helm

import androidx.compose.ui.window.ComposeUIViewController
import androidx.compose.ui.uikit.OnFocusBehavior
import io.ktor.client.HttpClient
import io.ktor.client.engine.darwin.Darwin
import online.luchik.helm.ui.TillerApp
import platform.UIKit.UIViewController

private val http = HttpClient(Darwin)
fun OpenAssistantUrl(url: String) { online.luchik.helm.state.DeepLink.assistantUrl(url) }
fun AssistantBackgrounded() {
    VoicePresentation.foreground.value = false
    online.luchik.helm.ui.VoiceCall.end()
    MediaLifecycle.backgrounded()
}
fun AssistantForegrounded() { VoicePresentation.foreground.value=true }

fun MainViewController(): UIViewController = ComposeUIViewController(
    configure = {
        // The chat layout drives itself from WindowInsets.ime; the default
        // focus auto-lift fights that and double-moves the composer.
        onFocusBehavior = OnFocusBehavior.DoNothing
    },
) { TillerApp(http) }
