package online.luchik.helm

import platform.UIKit.*
import kotlinx.serialization.json.*

actual object ContextPlatform {
    actual fun capability(category: String): String = when(category) {
        "diagnostics" -> "Collector heartbeat while Tiller is open"
        "activity" -> "Battery snapshot · no cross-app activity access"
        "health" -> "HealthKit purpose and entitlements not configured"
        "home" -> "Server-side authorized Home Watch feed · workspace setting"
        else -> "Not supported by this iOS collector"
    }
    actual fun request(category: String) { }
    actual suspend fun sample(categories: Set<String>): List<ContextSample> {
        if("activity" !in categories) { UIDevice.currentDevice.batteryMonitoringEnabled=false; return emptyList() }
        val device=UIDevice.currentDevice
        device.batteryMonitoringEnabled=true
        val level=device.batteryLevel
        if(level<0) return emptyList()
        // The states are entries of the UIDeviceBatteryState enum, not top-level
        // constants, so they have to be qualified to resolve.
        val charging=when(device.batteryState) {
            UIDeviceBatteryState.UIDeviceBatteryStateCharging,UIDeviceBatteryState.UIDeviceBatteryStateFull -> "yes"
            UIDeviceBatteryState.UIDeviceBatteryStateUnplugged -> "no"
            else -> "unknown"
        }
        return listOf(ContextSample("device.state","activity",buildJsonObject {
            put("batteryPercent",(level*100).coerceIn(0f,100f));put("charging",charging);put("network","unknown")
        }))
    }
}
