package online.luchik.helm

import platform.Foundation.NSBundle
import platform.Foundation.NSURL
import platform.UIKit.UIApplication

actual fun appPlatform(): String = "ios"

actual fun appChannel(): String = online.luchik.helm.state.CHANNEL_PHONE

actual fun appVersionCode(): Long =
    (NSBundle.mainBundle.objectForInfoDictionaryKey("CFBundleVersion") as? String)?.toLongOrNull() ?: 0L

actual fun appVersionName(): String =
    (NSBundle.mainBundle.objectForInfoDictionaryKey("CFBundleShortVersionString") as? String) ?: "?"

actual fun openUrl(url: String) {
    NSURL.URLWithString(url)?.let { UIApplication.sharedApplication.openURL(it) }
}

actual suspend fun installAndroidAutoUpdate(
    client: online.luchik.helm.net.HelmClient,
    update: online.luchik.helm.state.NativeUpdate,
    report: (String) -> Unit,
): Unit = throw UnsupportedOperationException("Android Auto updates install only on Android.")

actual fun androidAutoInstallRecord(): AndroidAutoInstallRecord? = null
