package online.luchik.helm

import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import online.luchik.helm.net.HelmClient
import online.luchik.helm.state.CHANNEL_AUTO
import online.luchik.helm.state.NativeUpdate
import online.luchik.helm.state.updateApkPath

/**
 * KingInstaller (github.com/fcaronte/KingInstaller): the sideload tool root uses. It hands the APK
 * to the system package installer with Google Play named as the installer of record — the record
 * Android Auto 18 requires. Whether the PackageInstaller keeps that name depends on the caller and
 * the patch level (Android 16-QPR2/17 shipped the guard inverted, CVE-2026-49887): today its
 * classic mode works on the owner's Android 17 phone and the privileged Shizuku/adb paths do not;
 * a patch flips that. KingInstaller offers both modes, a self-install from Tiller could only ever
 * be the classic flavour, so Tiller hands it the verified download (it registers ACTION_VIEW/SEND
 * for an APK content:// URI). docs/ops/ANDROID-AUTO.md.
 */
internal const val KING_INSTALLER_PACKAGE = "com.example.kinginstaller"

private const val APK_MIME = "application/vnd.android.package-archive"

actual fun androidAutoInstallRecord(): AndroidAutoInstallRecord? {
    if (appChannel() != CHANNEL_AUTO || Build.VERSION.SDK_INT < 30) return null
    val app = runCatching { AppContext.app }.getOrNull() ?: return null
    val source = runCatching { app.packageManager.getInstallSourceInfo(app.packageName) }.getOrNull() ?: return null
    return AndroidAutoInstallRecord(source.installingPackageName, source.initiatingPackageName,
        online.luchik.helm.state.androidAutoRecordAccepted(source.installingPackageName, source.initiatingPackageName))
}

actual suspend fun installAndroidAutoUpdate(client: HelmClient, update: NativeUpdate, report: (String) -> Unit) {
    val app = AppContext.app
    suspend fun say(line: String) = withContext(Dispatchers.Main) { report(line) }
    check(appChannel() == CHANNEL_AUTO && update.channel == CHANNEL_AUTO) { "This build does not take Android Auto updates." }
    check(update.versionCode > appVersionCode()) { "This build is already up to date." }
    check(update.sha256.length == 64 && update.size > 0) { "The update feed is incomplete. Check for updates again." }
    val pm = app.packageManager
    val dir = File(app.cacheDir, "updates").apply { mkdirs() }
    val apk = File(dir, "tiller-auto-${update.versionCode}.apk")
    // One verified download at a time; anything older is dead weight (~80 MB each).
    dir.listFiles()?.filter { it.name != apk.name }?.forEach { it.delete() }
    if (!(apk.isFile && apk.length() == update.size && withContext(Dispatchers.IO) { sha256(apk) } == update.sha256)) {
        apk.delete()
        val part = File(dir, apk.name + ".part")
        val percent = MutableStateFlow(0)
        try {
            coroutineScope {
                val shown = launch(Dispatchers.Main) { percent.collect { report("Downloading update · $it%") } }
                val digest = MessageDigest.getInstance("SHA-256")
                withContext(Dispatchers.IO) {
                    FileOutputStream(part).use { out ->
                        client.downloadNativeApk(updateApkPath(CHANNEL_AUTO), update.size, sink = { buffer, count ->
                            out.write(buffer, 0, count)
                            digest.update(buffer, 0, count)
                        }) { total -> percent.value = (total * 100 / update.size).toInt() }
                        out.fd.sync()
                    }
                }
                shown.cancelAndJoin()
                val got = digest.digest().joinToString("") { "%02x".format(it) }
                check(got == update.sha256) { "The download does not match the published update (digest). Retry." }
                check(part.renameTo(apk)) { "Could not store the update. Free some space and retry." }
            }
        } finally {
            part.delete()
        }
    }

    say("Checking the downloaded build…")
    withContext(Dispatchers.IO) { verifyArchive(app.packageName, apk, update, pm) }

    // Hand the verified APK to KingInstaller (classic mode), which records the install the way
    // Android Auto accepts. Firing the system installer directly would record Tiller as the
    // installer on this firmware and Android Auto would hide Tiller.
    check(kingInstallerHandlesApks(pm)) {
        "Install KingInstaller (classic mode) to update without losing Android Auto, then tap Retry. " +
            "The verified update is saved at ${apk.absolutePath}."
    }
    val uri = FileProvider.getUriForFile(app, "${app.packageName}.camera", apk)
    val intent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, APK_MIME)
        .setPackage(KING_INSTALLER_PACKAGE)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    withContext(Dispatchers.Main) {
        app.startActivity(intent)
        report("Verified. In KingInstaller choose classic mode and confirm — keeps Tiller on Android Auto.")
    }
}

/** True when KingInstaller is installed and can receive an APK by intent (classic install path). */
private fun kingInstallerHandlesApks(pm: PackageManager): Boolean = runCatching {
    pm.getPackageInfo(KING_INSTALLER_PACKAGE, 0)
    val probe = Intent(Intent.ACTION_VIEW)
        .setDataAndType(android.net.Uri.parse("content://probe/x.apk"), APK_MIME)
        .setPackage(KING_INSTALLER_PACKAGE)
    val matches = if (Build.VERSION.SDK_INT >= 33) pm.queryIntentActivities(probe, PackageManager.ResolveInfoFlags.of(0))
        else @Suppress("DEPRECATION") pm.queryIntentActivities(probe, 0)
    matches.isNotEmpty()
}.getOrDefault(false)

/** Refuses anything that is not exactly the published Android Auto build of this app, signed by this app's key. */
private fun verifyArchive(packageName: String, apk: File, update: NativeUpdate, pm: PackageManager) {
    val flags = PackageManager.GET_META_DATA or if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else @Suppress("DEPRECATION") PackageManager.GET_SIGNATURES
    val archive = (if (Build.VERSION.SDK_INT >= 33) pm.getPackageArchiveInfo(apk.path, PackageManager.PackageInfoFlags.of(flags.toLong()))
        else @Suppress("DEPRECATION") pm.getPackageArchiveInfo(apk.path, flags))
        ?: error("The downloaded file is not an Android app. Retry.")
    check(archive.packageName == packageName) { "The download is a different app (${archive.packageName}); not installing it." }
    check(versionCodeOf(archive) == update.versionCode) { "The download is build ${versionCodeOf(archive)}, not the published ${update.versionCode}. Check for updates again." }
    check(archive.applicationInfo?.metaData?.getString(CHANNEL_META_KEY) == CHANNEL_AUTO) {
        "The download is not an Android Auto build; installing it would remove Tiller from Android Auto."
    }
    val installed = if (Build.VERSION.SDK_INT >= 33) pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
        else @Suppress("DEPRECATION") pm.getPackageInfo(packageName, flags)
    val want = signerDigests(installed)
    check(want.isNotEmpty() && signerDigests(archive) == want) { "The download is not signed with Tiller's release key; not installing it." }
}

private fun versionCodeOf(info: PackageInfo): Long =
    if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else @Suppress("DEPRECATION") info.versionCode.toLong()

private fun signerDigests(info: PackageInfo): Set<String> {
    val signatures = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners
        else @Suppress("DEPRECATION") info.signatures
    return signatures.orEmpty().map { signature ->
        MessageDigest.getInstance("SHA-256").digest(signature.toByteArray()).joinToString("") { "%02x".format(it) }
    }.toSet()
}


private fun sha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            digest.update(buffer, 0, read)
        }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}
