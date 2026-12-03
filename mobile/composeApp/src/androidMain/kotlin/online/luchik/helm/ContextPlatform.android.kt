package online.luchik.helm

import android.Manifest
import android.app.AppOpsManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Process
import android.provider.Settings
import android.service.notification.NotificationListenerService
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import java.lang.ref.WeakReference

actual object ContextPlatform {
    var activity = WeakReference<MainActivity>(null)
    private fun usageAllowed(): Boolean {
        val ctx=AppContext.app
        return (ctx.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager)
            .checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS,Process.myUid(),ctx.packageName)==AppOpsManager.MODE_ALLOWED
    }
    private fun locationAllowed() = ContextCompat.checkSelfPermission(AppContext.app,Manifest.permission.ACCESS_COARSE_LOCATION)==PackageManager.PERMISSION_GRANTED
    actual fun capability(category: String): String = when(category) {
        "diagnostics" -> "Request/frame timings, process resources and crash/ANR counts"
        "activity" -> if(usageAllowed()) "Battery, network and aggregate app usage · access granted" else "Battery/network ready · tap for optional usage access"
        "notifications" -> if(ContextNotifications.connected!=null) "Active notification count · no titles or message content" else "Tap to grant notification access · counts only"
        "location" -> if(locationAllowed()) "Recent OS location · background catch-up needs separate opt-in and permission" else "Tap to request approximate location"
        "background-location" -> if(backgroundLocationAllowed()) "OS background permission granted · only recent cached fixes, no continuous GPS" else "OS background permission missing · choose Location / Allow all the time in app settings"
        "home" -> "Server-side authorized Home Watch feed · workspace setting"
        else -> "Unavailable: separate health-purpose integration required"
    }
    actual fun request(category: String) {
        when(category) {
            // Attaching happens only in sample(), after fresh server consent.
            "refresh-diagnostics" -> activity.get()?.runOnUiThread { ContextFrames.detach() }
            "background" -> ContextWorker.configure(Storage.get("context.background")!="true")
            "location" -> activity.get()?.requestContextLocation()
            "background-location" -> activity.get()?.requestContextBackgroundLocation()
            "activity" -> AppContext.app.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            "notifications" -> AppContext.app.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }
    actual suspend fun sample(categories: Set<String>): List<ContextSample> = withContext(Dispatchers.IO) {
        val ctx=AppContext.app; val samples=mutableListOf<ContextSample>(); val now=System.currentTimeMillis()
        if("diagnostics" in categories) {
            if(VoicePresentation.foreground.value)activity.get()?.let { host -> host.runOnUiThread {
                val status=PersonalContext.status
                if(VoicePresentation.foreground.value && Storage.get("context.enabled.diagnostics")=="true" &&
                    status?.get("paused")?.jsonPrimitive?.boolean==false &&
                    status["consent"]?.jsonObject?.get("diagnostics")?.jsonObject?.get("sync")?.jsonPrimitive?.boolean==true)
                    ContextFrames.attach(host.window)
                else ContextFrames.detach()
            } }
            ContextFrames.drain()?.let { samples+=it }
            if(android.os.Build.VERSION.SDK_INT>=30) {
                val manager=ctx.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
                val cursor=Storage.get("context.exit.cursor")?.toLongOrNull() ?: now.also { Storage.put("context.exit.cursor",it.toString()) }
                manager.getHistoricalProcessExitReasons(null,0,10).filter { it.timestamp>cursor && it.reason in listOf(android.app.ApplicationExitInfo.REASON_CRASH,android.app.ApplicationExitInfo.REASON_CRASH_NATIVE,android.app.ApplicationExitInfo.REASON_ANR) }.sortedBy { it.timestamp }.forEach { exit ->
                    samples+=ContextSample("client.failure","diagnostics",buildJsonObject { put("source","native");put("fatal",1) },exit.timestamp,"context.exit.cursor" to exit.timestamp.toString())
                }
            }
            val runtime=Runtime.getRuntime()
            samples+=ContextSample("client.resources","diagnostics",buildJsonObject {
                put("heapBytes",runtime.totalMemory()-runtime.freeMemory());put("cpuMs",android.os.Process.getElapsedCpuTime())
                put("uptimeMs",android.os.SystemClock.elapsedRealtime())
            })
        } else { activity.get()?.runOnUiThread { ContextFrames.detach() }; Storage.put("context.exit.cursor",now.toString()) }
        if("activity" in categories) {
            if(VoicePresentation.foreground.value && activity.get()?.hasWindowFocus()==true) {
                contextSensor(android.hardware.Sensor.TYPE_LIGHT,"light")?.let { samples+=it }
                contextSensor(android.hardware.Sensor.TYPE_PRESSURE,"pressure")?.let { samples+=it }
            }
            val battery=ctx.registerReceiver(null,IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val level=battery?.getIntExtra(BatteryManager.EXTRA_LEVEL,-1) ?: -1
            val scale=battery?.getIntExtra(BatteryManager.EXTRA_SCALE,100) ?: 100
            val cm=ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val caps=cm.getNetworkCapabilities(cm.activeNetwork)
            val network=when {
                caps==null -> "offline"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                else -> "unknown"
            }
            if(level>=0 && scale>0) samples += ContextSample("device.state","activity",buildJsonObject {
                put("batteryPercent",(level*100.0/scale).coerceIn(0.0,100.0))
                put("charging",if((battery?.getIntExtra(BatteryManager.EXTRA_PLUGGED,0) ?: 0)>0) "yes" else "no")
                put("network",network)
            })
            // Incremental event intervals; initial foreground state is unknown.
            if(usageAllowed()) {
                val since=(Storage.get("context.usage.cursor")?.toLongOrNull() ?: now).coerceIn(now-86_400_000,now)
                val manager=ctx.getSystemService(Context.USAGE_STATS_SERVICE) as android.app.usage.UsageStatsManager
                val events=manager.queryEvents(since,now)
                val event=android.app.usage.UsageEvents.Event(); val apps=mutableSetOf<String>()
                var started: Long?=null; var duration=0L
                while(events.hasNextEvent()) {
                    events.getNextEvent(event)
                    if(event.eventType==android.app.usage.UsageEvents.Event.ACTIVITY_RESUMED) {
                        started?.let { duration+=(event.timeStamp-it).coerceAtLeast(0) }
                        started=event.timeStamp; apps+=event.packageName
                    } else if(event.eventType==android.app.usage.UsageEvents.Event.ACTIVITY_PAUSED) {
                        started?.let { duration+=(event.timeStamp-it).coerceAtLeast(0) }; started=null
                    }
                }
                started?.let { duration+=(now-it).coerceAtLeast(0) }
                if(now>since) samples+=ContextSample("activity.usage","activity",buildJsonObject {
                    put("durationMs",duration.coerceIn(0,now-since)); put("apps",apps.size); put("coverageMs",now-since)
                },checkpoint="context.usage.cursor" to now.toString())
                else Storage.put("context.usage.cursor",now.toString())
            }
        } else Storage.put("context.usage.cursor",now.toString())
        if("notifications" in categories) ContextNotifications.connected?.let { listener ->
            runCatching { listener.activeNotifications?.size }.getOrNull()?.let { count ->
                samples+=ContextSample("notification.count","notifications",buildJsonObject { put("count",count) })
            }
        }
        if("location" in categories && contextLocationAllowed(
                foreground=VoicePresentation.foreground.value && activity.get()?.hasWindowFocus()==true,
                coarsePermission=locationAllowed(),
                backgroundEnabled=Storage.get("context.background")=="true",
                backgroundLocationEnabled=Storage.get("context.background.location")=="true",
                backgroundPermission=backgroundLocationAllowed())) {
            val manager=ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager
            val fix=manager.getProviders(true).mapNotNull { provider -> runCatching { manager.getLastKnownLocation(provider) }.getOrNull() }
                .filter { it.hasAccuracy() && now-it.time in 0..300_000 }.maxByOrNull { it.time }
            if(fix!=null && fix.time > (Storage.get("context.location.cursor")?.toLongOrNull() ?: 0)) {
                samples+=ContextSample("location.fix","location",buildJsonObject {
                    put("latitude",fix.latitude);put("longitude",fix.longitude);put("accuracyMeters",fix.accuracy)
                },fix.time,checkpoint="context.location.cursor" to fix.time.toString())
            }
        }
        samples
    }
    private fun backgroundLocationAllowed() = locationAllowed() && (android.os.Build.VERSION.SDK_INT<29 ||
        ContextCompat.checkSelfPermission(AppContext.app,Manifest.permission.ACCESS_BACKGROUND_LOCATION)==PackageManager.PERMISSION_GRANTED)
}

class ContextNotifications: NotificationListenerService() {
    override fun onListenerConnected() { connected=this }
    override fun onListenerDisconnected() { if(connected===this) connected=null }
    override fun onDestroy() { if(connected===this) connected=null; super.onDestroy() }
    companion object { @Volatile var connected: ContextNotifications?=null; private set }
}
