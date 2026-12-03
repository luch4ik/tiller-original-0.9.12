package online.luchik.helm

import java.awt.Desktop
import java.net.URI

actual fun appPlatform(): String = "desktop"

actual fun appChannel(): String = online.luchik.helm.state.CHANNEL_PHONE

actual fun appVersionCode(): Long = 0L
actual fun appVersionName(): String = "dev"

actual fun openUrl(url: String) {
    runCatching { Desktop.getDesktop().browse(URI(url)) }
}

actual suspend fun installAndroidAutoUpdate(
    client: online.luchik.helm.net.HelmClient,
    update: online.luchik.helm.state.NativeUpdate,
    report: (String) -> Unit,
): Unit = throw UnsupportedOperationException("Android Auto updates install only on Android.")

actual fun androidAutoInstallRecord(): AndroidAutoInstallRecord? = null
