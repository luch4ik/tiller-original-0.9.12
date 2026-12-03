package online.luchik.helm

import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

actual object ContextPlatform {
    actual fun capability(category: String): String = when(category) {
        "diagnostics" -> "Request timings, JVM resources and collector heartbeat"
        "activity" -> "Linux battery/network snapshot · no other-app tracking"
        "home" -> "Server-side authorized Home Watch feed · workspace setting"
        else -> "Not supported by this desktop collector"
    }
    actual fun request(category: String) { }
    actual suspend fun sample(categories: Set<String>): List<ContextSample> = withContext(Dispatchers.IO) {
        val samples=mutableListOf<ContextSample>()
        if("diagnostics" in categories) {
            val runtime=Runtime.getRuntime()
            samples+=ContextSample("client.resources","diagnostics",buildJsonObject {
                put("heapBytes",runtime.totalMemory()-runtime.freeMemory())
                put("cpuMs",ProcessHandle.current().info().totalCpuDuration().orElse(java.time.Duration.ZERO).toMillis())
                put("uptimeMs",java.lang.management.ManagementFactory.getRuntimeMXBean().uptime)
            })
        }
        if("activity" !in categories) return@withContext samples
        val battery=File("/sys/class/power_supply").listFiles()?.firstOrNull { File(it,"type").readText().trim()=="Battery" }
        val percent=battery?.let { File(it,"capacity").readText().trim().toIntOrNull() }
        if(percent==null) return@withContext samples
        val charging=when(File(battery,"status").readText().trim()) { "Charging","Full" -> "yes"; "Discharging" -> "no"; else -> "unknown" }
        val interfaces=File("/sys/class/net").listFiles()?.filter { it.name!="lo" && runCatching { File(it,"operstate").readText().trim()=="up" }.getOrDefault(false) }.orEmpty()
        val network=when { interfaces.isEmpty()->"offline"; interfaces.any { File(it,"wireless").exists() }->"wifi"; else->"unknown" }
        samples+=ContextSample("device.state","activity",buildJsonObject {
            put("batteryPercent",percent.coerceIn(0,100));put("charging",charging);put("network",network)
        })
        samples
    }
}
