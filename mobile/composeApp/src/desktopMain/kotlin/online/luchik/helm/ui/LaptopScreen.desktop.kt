package online.luchik.helm.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import online.luchik.helm.openUrl

/** No car display here: the page opens in the system browser, as before. */
@Composable
actual fun LaptopScreenViewer(link: suspend () -> String, onClose: () -> Unit) {
    LaunchedEffect(Unit) {
        runCatching { link() }.onSuccess { openUrl(it) }
        onClose()
    }
}
