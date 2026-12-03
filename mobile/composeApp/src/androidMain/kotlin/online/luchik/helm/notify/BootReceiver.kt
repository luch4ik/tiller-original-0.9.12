package online.luchik.helm.notify

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import online.luchik.helm.AppContext
import online.luchik.helm.SecureStorage
import online.luchik.helm.digest.DailyDigestScheduler
import online.luchik.helm.state.AppPreferences

/**
 * Restore alerts after a boot or an update. Both broadcasts are exemptions from Android's
 * background foreground-start ban, and the listener's `specialUse` type is not among those
 * Android 15 bars from BOOT_COMPLETED (dataSync, camera, mediaPlayback, phoneCall,
 * mediaProjection, microphone). A refusal anyway is caught in [AwayService.start]; the
 * catch-up worker covers alerts until the app is opened.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED &&
            intent.action != Intent.ACTION_MY_PACKAGE_REPLACED
        ) {
            return
        }
        // Only claim a foreground slot once the app is actually paired.
        if (SecureStorage.get(context, "url").isNullOrEmpty()) return
        if (SecureStorage.get(context, "token").isNullOrEmpty()) return
        // WorkManager survives reboots on its own; this re-pins the daily
        // digest after an update and heals a slot the system dropped.
        AppContext.ensure(context)
        if (AppPreferences.dailyDigestEnabled) {
            DailyDigestScheduler.schedule(context, AppPreferences.dailyDigestHour, AppPreferences.dailyDigestMinute)
        }
        AwayCatchUpWorker.schedule(context)
        AwayService.start(context)
        // An update can bring new action shortcuts; Routines should see them before the app is opened.
        if (intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) online.luchik.helm.assistant.AssistantShortcuts.install(context)
    }
}
