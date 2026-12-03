package online.luchik.helm.ui

import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.ImageComposeScene
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.toComposeImageBitmap
import com.sun.net.httpserver.HttpServer
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.util.Collections
import java.util.concurrent.Executors
import online.luchik.helm.net.HelmClient
import org.jetbrains.skia.Bitmap
import org.jetbrains.skia.EncodedImageFormat
import org.jetbrains.skia.Image
import org.jetbrains.skia.Surface

// Media fixtures for the zoom tests: real PNGs, a media-only helm, frame pumping.

internal const val RED = 0xFFFF0000.toInt()
internal const val GREEN = 0xFF00FF00.toInt()

internal fun png(width: Int, height: Int, argb: Int): ByteArray {
    val surface = Surface.makeRasterN32Premul(width, height)
    surface.canvas.clear(argb)
    return surface.makeImageSnapshot().encodeToData(EncodedImageFormat.PNG)!!.bytes
}

internal fun imageBitmap(width: Int, height: Int, argb: Int): ImageBitmap =
    Image.makeFromEncoded(png(width, height, argb)).toComposeImageBitmap()

internal fun Int.isNear(argb: Int): Boolean =
    (0..24 step 8).all { shift -> kotlin.math.abs(((this ushr shift) and 0xff) - ((argb ushr shift) and 0xff)) < 24 }

/** A helm that only serves `/api/fs/media`, from memory, and remembers what was asked. */
internal class MediaHelm(private val files: Map<String, ByteArray>) : AutoCloseable {
    val requested: MutableList<String> = Collections.synchronizedList(mutableListOf())
    private val pool = Executors.newCachedThreadPool()
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/api/fs/media") { exchange ->
            val path = URLDecoder.decode(exchange.requestURI.rawQuery.removePrefix("path="), Charsets.UTF_8)
            requested += path
            val bytes = files[path]
            if (bytes == null) {
                exchange.sendResponseHeaders(404, -1)
            } else {
                exchange.responseHeaders.add("content-type", "image/png")
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            exchange.close()
        }
        executor = pool
        start()
    }
    val http = HttpClient(OkHttp)
    val client = HelmClient(http, "http://127.0.0.1:${server.address.port}", "test")

    override fun close() {
        http.close()
        server.stop(0)
        pool.shutdownNow()
    }
}

/** Frames 50 ms apart (animations settle) until [done] holds or the deadline passes. */
internal fun ImageComposeScene.renderUntil(timeoutMs: Long = 10_000, done: (Bitmap) -> Boolean): Bitmap {
    val deadline = System.currentTimeMillis() + timeoutMs
    var frame = 0L
    while (true) {
        Snapshot.sendApplyNotifications()
        val shot = Bitmap.makeFromImage(render(frame * 50_000_000L))
        if (done(shot) || System.currentTimeMillis() > deadline) return shot
        frame++
        Thread.sleep(15)
    }
}

