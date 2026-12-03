package online.luchik.helm

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import online.luchik.helm.state.CHANNEL_AUTO
import online.luchik.helm.state.CHANNEL_PHONE

actual fun appPlatform(): String = "android"

/** Manifest meta-data the Android Auto build adds (autoMain/AndroidManifest.xml); absent = phone. */
internal const val CHANNEL_META_KEY = "online.luchik.helm.channel"

@Volatile private var installedChannel: String? = null

/** Read once from the installed package; a failed read (no context yet) is retried, never cached. */
actual fun appChannel(): String = installedChannel ?: runCatching {
    val app = AppContext.app
    val info = if (Build.VERSION.SDK_INT >= 33) {
        app.packageManager.getApplicationInfo(app.packageName, PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()))
    } else {
        @Suppress("DEPRECATION") app.packageManager.getApplicationInfo(app.packageName, PackageManager.GET_META_DATA)
    }
    if (info.metaData?.getString(CHANNEL_META_KEY) == CHANNEL_AUTO) CHANNEL_AUTO else CHANNEL_PHONE
}.getOrNull()?.also { installedChannel = it } ?: CHANNEL_PHONE

private fun packageInfo() = AppContext.app.packageManager.getPackageInfo(AppContext.app.packageName, 0)

actual fun appVersionCode(): Long = runCatching {
    val info = packageInfo()
    if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else @Suppress("DEPRECATION") info.versionCode.toLong()
}.getOrDefault(0L)

actual fun appVersionName(): String = runCatching {
    packageInfo().versionName ?: "?"
}.getOrDefault("?")

actual fun openUrl(url: String) {
    runCatching {
        AppContext.app.startActivity(
            Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}
