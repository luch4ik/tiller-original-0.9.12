package online.luchik.helm

import java.io.File
import java.net.StandardProtocolFamily
import java.net.UnixDomainSocketAddress
import java.nio.channels.Channels
import java.nio.channels.SocketChannel
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Talks to the running Hyprland instance. The service-style problem the helm
 * already solved applies here too: HYPRLAND_INSTANCE_SIGNATURE in our
 * environment can name a compositor that has since restarted, so the newest
 * instance directory with a live control socket wins over the variable.
 */
object Hyprland {
    private val json = Json { ignoreUnknownKeys = true }

    private fun runtimeDir(): File = File(System.getenv("XDG_RUNTIME_DIR") ?: "/run/user/${ProcessHandle.current().pid()}")

    fun signature(): String? {
        val root = File(runtimeDir(), "hypr")
        val fromEnv = System.getenv("HYPRLAND_INSTANCE_SIGNATURE")
        if (fromEnv != null && File(root, "$fromEnv/.socket.sock").exists()) return fromEnv
        return root.listFiles { f -> f.isDirectory && File(f, ".socket.sock").exists() }
            ?.maxByOrNull { it.lastModified() }?.name
    }

    val available: Boolean get() = signature() != null

    private fun hyprctl(vararg args: String): String? {
        val sig = signature() ?: return null
        return runCatching {
            val proc = ProcessBuilder(listOf("hyprctl") + args)
                .redirectErrorStream(false)
                .apply { environment()["HYPRLAND_INSTANCE_SIGNATURE"] = sig }
                .start()
            val out = proc.inputStream.bufferedReader().readText()
            if (!proc.waitFor(3, TimeUnit.SECONDS)) { proc.destroyForcibly(); return null }
            out
        }.getOrNull()
    }

    private fun JsonObject.window(): DesktopWindow? {
        val address = this["address"]?.jsonPrimitive?.content ?: return null
        return DesktopWindow(
            address = address,
            title = this["title"]?.jsonPrimitive?.content ?: "",
            appClass = this["class"]?.jsonPrimitive?.content ?: "",
            pid = this["pid"]?.jsonPrimitive?.longOrNull ?: 0L,
        )
    }

    fun clients(): List<DesktopWindow> = runCatching {
        (json.parseToJsonElement(hyprctl("-j", "clients") ?: return emptyList()) as JsonArray)
            .mapNotNull { (it as? JsonObject)?.window() }
    }.getOrDefault(emptyList())

    fun activeWindow(): DesktopWindow? = runCatching {
        json.parseToJsonElement(hyprctl("-j", "activewindow") ?: return null).jsonObject.window()
    }.getOrNull()

    /**
     * Raise a window. Hyprland 0.56 with a Lua config evaluates the dispatch
     * argument as Lua (`hl.dispatch(...)`), so the classic
     * `focuswindow address:…` spelling is a syntax error there; the Lua form
     * is tried first and the classic one only when the compositor rejects it.
     */
    fun focusWindow(address: String): Boolean {
        if (!address.matches(Regex("^0x[0-9a-fA-F]+$"))) return false
        val lua = hyprctl("dispatch", "hl.dsp.focus({ window = \"address:$address\" })")
        if (lua != null && lua.trim().equals("ok", ignoreCase = true)) return true
        val classic = hyprctl("dispatch", "focuswindow", "address:$address") ?: return false
        return classic.trim().equals("ok", ignoreCase = true)
    }

    /**
     * Raise this process's helm window. `toFront()` alone is advisory under
     * a tiling compositor; the bar glyph and `tiller://` links expect the
     * window to actually take focus, wherever its workspace is.
     */
    fun focusSelf(): Boolean {
        val me = ProcessHandle.current().pid()
        val own = clients().firstOrNull { it.appClass == DesktopHost.APP_CLASS && it.pid == me && !it.title.endsWith("Ask") }
            ?: return false
        return focusWindow(own.address)
    }

    /** Scale of the focused monitor, for `sun.java2d.uiScale` under XWayland zero-scaling. */
    fun focusedScale(): Double? = runCatching {
        val monitors = json.parseToJsonElement(hyprctl("-j", "monitors") ?: return null).jsonArray
        val focused = monitors.firstOrNull { (it as? JsonObject)?.get("focused")?.jsonPrimitive?.booleanOrNull == true }
            ?: monitors.firstOrNull()
        (focused as? JsonObject)?.get("scale")?.jsonPrimitive?.doubleOrNull
    }.getOrNull()

    /**
     * Focus changes from the event socket. `activewindow>>class,title` arrives
     * a line before `activewindowv2>>address`; the pair is emitted once the
     * address lands so consumers see one complete window per change.
     */
    fun activeWindowFlow(): Flow<DesktopWindow> = callbackFlow {
        val sig = signature() ?: run { close(); return@callbackFlow }
        val path = File(runtimeDir(), "hypr/$sig/.socket2.sock")
        val channel = SocketChannel.open(StandardProtocolFamily.UNIX)
        channel.connect(UnixDomainSocketAddress.of(path.toPath()))
        val reader = Channels.newInputStream(channel).bufferedReader()
        var pendingClass = ""
        var pendingTitle = ""
        val worker = Thread({
            try {
                while (true) {
                    val line = reader.readLine() ?: break
                    val sep = line.indexOf(">>")
                    if (sep < 0) continue
                    val event = line.substring(0, sep)
                    val data = line.substring(sep + 2)
                    when (event) {
                        "activewindow" -> {
                            val comma = data.indexOf(',')
                            pendingClass = if (comma >= 0) data.substring(0, comma) else data
                            pendingTitle = if (comma >= 0) data.substring(comma + 1) else ""
                        }
                        "activewindowv2" -> {
                            val address = if (data.startsWith("0x")) data else "0x$data"
                            trySend(DesktopWindow(address, pendingTitle, pendingClass, 0L))
                        }
                    }
                }
            } catch (_: Exception) {
            } finally {
                close()
            }
        }, "hyprland-events").apply { isDaemon = true }
        worker.start()
        awaitClose { runCatching { channel.close() } }
    }.flowOn(Dispatchers.IO)
}
