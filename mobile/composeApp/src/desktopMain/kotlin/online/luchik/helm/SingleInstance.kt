package online.luchik.helm

import java.io.File
import java.net.StandardProtocolFamily
import java.net.UnixDomainSocketAddress
import java.nio.channels.Channels
import java.nio.channels.ServerSocketChannel
import java.nio.channels.SocketChannel

/**
 * One helm window per login. A second launch hands its arguments to the
 * running process over a unix socket and exits — that is how `tiller://`
 * links, the bar and the quick-composer key reach an app that is already up.
 */
object SingleInstance {
    private val path: File
        get() = File(System.getenv("XDG_RUNTIME_DIR") ?: "/tmp", "tiller-desktop.sock")

    /** True when a live instance accepted the arguments. */
    fun forward(args: List<String>): Boolean {
        if (!path.exists()) return false
        return runCatching {
            SocketChannel.open(StandardProtocolFamily.UNIX).use { channel ->
                channel.connect(UnixDomainSocketAddress.of(path.toPath()))
                val payload = (args.ifEmpty { listOf("raise") }).joinToString("\n") + "\n"
                Channels.newOutputStream(channel).use { it.write(payload.toByteArray()) }
            }
            true
        }.getOrElse {
            // Stale socket from a crashed process: take it over.
            path.delete()
            false
        }
    }

    fun serve(onLine: (String) -> Unit) {
        val server = runCatching {
            path.delete()
            ServerSocketChannel.open(StandardProtocolFamily.UNIX).apply {
                bind(UnixDomainSocketAddress.of(path.toPath()))
            }
        }.getOrElse { return }
        Runtime.getRuntime().addShutdownHook(Thread { runCatching { server.close(); path.delete() } })
        Thread({
            while (true) {
                val client = runCatching { server.accept() }.getOrNull() ?: break
                runCatching {
                    Channels.newInputStream(client).bufferedReader().useLines { lines ->
                        lines.map { it.trim() }.filter { it.isNotEmpty() }.forEach(onLine)
                    }
                }
                runCatching { client.close() }
            }
        }, "tiller-single-instance").apply { isDaemon = true }.start()
    }
}
