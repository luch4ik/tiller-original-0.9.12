package online.luchik.helm.digest

import android.Manifest
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import online.luchik.helm.AppContext
import online.luchik.helm.MediaHost
import java.util.TimeZone

actual object DigestScheduler {
    actual fun apply(enabled: Boolean, hour: Int, minute: Int) {
        val ctx = AppContext.app
        if (enabled) DailyDigestScheduler.schedule(ctx, hour, minute) else DailyDigestScheduler.cancel(ctx)
    }

    actual fun runNow() = DailyDigestScheduler.runNow(AppContext.app)

    actual fun hasSmsAccess(): Boolean =
        ContextCompat.checkSelfPermission(AppContext.app, Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED

    actual fun requestSmsAccess(onResult: (Boolean) -> Unit) {
        if (hasSmsAccess()) { onResult(true); return }
        MediaHost.askPermissions(arrayOf(Manifest.permission.READ_SMS, Manifest.permission.READ_CONTACTS)) { granted ->
            onResult(granted[Manifest.permission.READ_SMS] == true || hasSmsAccess())
        }
    }
}

internal actual fun localZoneOffsetMinutes(atMs: Long): Int = TimeZone.getDefault().getOffset(atMs) / 60_000
internal actual fun localZoneId(): String = TimeZone.getDefault().id
