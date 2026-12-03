package online.luchik.helm

import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Presence for the shell: `~/.local/state/tiller/desktop.json`, rewritten on
 * change and once a minute as a heartbeat, `running=false` on exit. The nvx
 * bar watches the file (same pattern as palette.json) and shows a glyph with
 * the approval count; it never talks to the helm itself.
 */
object DesktopStatus {
    data class Snapshot(val connected: Boolean, val approvals: Int, val clarifies: Int, val thread: String?)

    const val HEARTBEAT_MS = 60_000L

    private val file: File by lazy {
        val base = System.getenv("XDG_STATE_HOME")?.takeIf { it.isNotBlank() }
            ?: (System.getProperty("user.home") + "/.local/state")
        File(base, "tiller/desktop.json")
    }
    private var last: Snapshot? = null

    @Synchronized
    fun write(snapshot: Snapshot, running: Boolean = true, force: Boolean = false) {
        if (!force && running && snapshot == last) return
        last = if (running) snapshot else null
        val json = buildJsonObject {
            put("running", running)
            put("pid", ProcessHandle.current().pid())
            put("connected", running && snapshot.connected)
            put("approvals", if (running) snapshot.approvals else 0)
            put("clarifies", if (running) snapshot.clarifies else 0)
            put("thread", if (running) snapshot.thread ?: "" else "")
            put("updatedAt", System.currentTimeMillis())
        }.toString()
        runCatching {
            file.parentFile.mkdirs()
            val tmp = File(file.parentFile, file.name + ".tmp")
            tmp.writeText(json)
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        }
    }

    /** Rewrites the last snapshot so `updatedAt` proves the app is still here. */
    @Synchronized
    fun heartbeat() {
        last?.let { write(it, force = true) }
    }

    /** Called once at startup; the hook marks the app gone on any orderly exit. */
    fun installExitHook() {
        Runtime.getRuntime().addShutdownHook(Thread {
            write(Snapshot(false, 0, 0, null), running = false, force = true)
        })
    }
}
