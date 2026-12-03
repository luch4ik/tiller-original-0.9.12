package online.luchik.helm

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Freedesktop notifications through `notify-send`, which the nvx shell renders
 * with action buttons. One card per key: a repeat replaces instead of stacking
 * (`--replace-id` needs the daemon's real id, so ids are remembered per key).
 */
object Notify {
    private val ids = ConcurrentHashMap<String, Long>()
    private val waiting = ConcurrentHashMap<String, Process>()

    fun send(
        key: String,
        summary: String,
        body: String,
        actions: List<Pair<String, String>>,
        critical: Boolean,
        onAction: (String?) -> Unit,
    ) {
        val args = mutableListOf("notify-send", "--app-name=Tiller", "--print-id")
        ids[key]?.let { args += "--replace-id=$it" }
        if (critical) args += listOf("--urgency=critical") else args += listOf("--expire-time=20000")
        actions.forEach { (k, label) -> args += listOf("--action=$k=$label") }
        if (actions.isNotEmpty()) args += "--wait"
        args += listOf("--", summary, body)
        Thread({
            runCatching {
                waiting[key]?.destroy()
                val proc = ProcessBuilder(args).redirectErrorStream(false).start()
                waiting[key] = proc
                var chosen: String? = null
                proc.inputStream.bufferedReader().useLines { lines ->
                    for (raw in lines) {
                        val line = raw.trim()
                        if (line.isEmpty()) continue
                        val asId = line.toLongOrNull()
                        if (asId != null && !ids.containsKey(key)) ids[key] = asId
                        else if (asId != null && ids[key] == null) ids[key] = asId
                        else if (asId == null) chosen = line
                        else if (ids[key] != asId) ids[key] = asId
                    }
                }
                if (!proc.waitFor(2, TimeUnit.MINUTES)) proc.destroy()
                waiting.remove(key, proc)
                if (actions.isNotEmpty()) onAction(chosen)
            }.onFailure { if (actions.isNotEmpty()) onAction(null) }
        }, "notify-$key").apply { isDaemon = true }.start()
    }

    fun dismiss(key: String) {
        val id = ids.remove(key) ?: return
        waiting.remove(key)?.destroy()
        runCatching {
            ProcessBuilder(
                "gdbus", "call", "--session", "--dest", "org.freedesktop.Notifications",
                "--object-path", "/org/freedesktop/Notifications",
                "--method", "org.freedesktop.Notifications.CloseNotification", id.toString(),
            ).start().waitFor(2, TimeUnit.SECONDS)
        }
    }
}
