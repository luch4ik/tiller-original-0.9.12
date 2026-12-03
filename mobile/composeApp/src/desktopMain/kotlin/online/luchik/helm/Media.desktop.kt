package online.luchik.helm

import java.awt.FileDialog
import java.awt.Frame
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.TimeUnit
import javax.swing.SwingUtilities
import kotlin.math.sqrt
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonPrimitive

/**
 * Desktop media: the portal file chooser (the desktop's own dialog, GTK
 * backend on this machine) with AWT's FileDialog as the fallback, and a
 * PipeWire dictation recorder whose clip goes to the helm's STT like the
 * phone's does.
 */
actual object Media {
    actual fun pickImages(onResult: (FilePickResult) -> Unit) = chooseFiles(true, onResult)
    actual fun takePhoto(onResult: (FilePickResult) -> Unit) {
        onResult(FilePickResult(errors = listOf("Camera capture is available in the phone app.")))
    }
    actual fun pickFiles(onResult: (FilePickResult) -> Unit) {
        chooseFiles(false, onResult)
    }

    private fun chooseFiles(imagesOnly: Boolean, onResult: (FilePickResult) -> Unit) {
        Thread({
            val picked = portalPick(imagesOnly, "Attach files")
            if (picked != null) onResult(DesktopBridge.readFiles(picked))
            else awtChoose(imagesOnly, onResult)
        }, "tiller-picker").apply { isDaemon = true }.start()
    }

    /**
     * `org.freedesktop.portal.FileChooser` through a small Python/GLib helper
     * shipped as a resource (the JVM has no D-Bus). Null means the portal is
     * unavailable — not a cancelled dialog, which is an empty list.
     */
    private fun portalPick(imagesOnly: Boolean, title: String): List<File>? = runCatching {
        val script = Media::class.java.getResourceAsStream("/portal-filechooser.py")?.readBytes() ?: return null
        val proc = ProcessBuilder("python3", "-", if (imagesOnly) "images" else "files", title)
            .redirectError(ProcessBuilder.Redirect.DISCARD)
            .start()
        proc.outputStream.use { it.write(script) }
        val out = proc.inputStream.bufferedReader().readText()
        if (!proc.waitFor(16, TimeUnit.MINUTES)) { proc.destroyForcibly(); return null }
        if (proc.exitValue() != 0) return null
        (Json.parseToJsonElement(out) as JsonArray).map { File(it.jsonPrimitive.content) }
    }.getOrNull()

    private fun awtChoose(imagesOnly: Boolean, onResult: (FilePickResult) -> Unit) {
        SwingUtilities.invokeLater {
            runCatching {
                val dialog = FileDialog(null as Frame?, "Attach files", FileDialog.LOAD)
                val selected = try {
                    if (imagesOnly) dialog.filenameFilter = java.io.FilenameFilter { _, name ->
                        name.substringAfterLast('.').lowercase() in listOf("jpg", "jpeg", "png", "webp", "gif", "heic", "avif")
                    }
                    dialog.isMultipleMode = true
                    dialog.isVisible = true
                    dialog.files.toList()
                } finally { dialog.dispose() }
                Thread { onResult(DesktopBridge.readFiles(selected)) }.start()
            }.onFailure { onResult(FilePickResult(errors = listOf("Could not open the file picker."))) }
        }
    }

    private fun pick(title: String, onResult: (PickedFile?) -> Unit) {
        Thread({
            val viaPortal = portalPick(false, title)
            if (viaPortal != null) {
                val file = viaPortal.firstOrNull()
                onResult(file?.let { runCatching { PickedFile(it.name, it.readBytes()) }.getOrNull() })
                return@Thread
            }
            SwingUtilities.invokeLater {
                val dialog = FileDialog(null as Frame?, title, FileDialog.LOAD)
                dialog.isVisible = true
                val file = dialog.files.firstOrNull()
                if (file == null) {
                    onResult(null)
                } else {
                    Thread {
                        onResult(runCatching { PickedFile(file.name, File(file.absolutePath).readBytes()) }.getOrNull())
                    }.start()
                }
            }
        }, "tiller-picker").apply { isDaemon = true }.start()
    }

    actual fun pickAudio(onResult: (PickedFile?) -> Unit) = pick("Pick an audio file", onResult)
    actual fun listCallRecordings(onResult: (List<RecordingMeta>) -> Unit) {
        onResult(emptyList()) // no call-recording store on this platform
    }

    actual fun loadRecording(id: String, name: String, onResult: (PickedFile?) -> Unit) {
        onResult(null)
    }

    actual fun pickImage(onResult: (PickedFile?) -> Unit) = pick("Pick a photo", onResult)

    // Playback stays with the phone; the desktop has no speaker plumbing yet.
    actual fun playAudio(bytes: ByteArray, onDone: () -> Unit) = onDone()
    actual fun stopAudio() {}

    // ------------------------------------------------------------ dictation
    //
    // `pw-record` writes 16 kHz mono PCM to a temp WAV while the composer
    // shows the level; stop transcodes to AAC with ffmpeg so the clip reaches
    // the helm as the `mic.m4a` the shared code names it. Without ffmpeg the
    // WAV goes as is — whisper reads either.

    private var recorder: Process? = null
    private var recordFile: File? = null

    @Synchronized
    actual fun startRecording(): Boolean {
        if (recorder != null) return false
        return runCatching {
            val file = File.createTempFile("tiller-dictation", ".wav")
            val proc = ProcessBuilder(
                "pw-record", "--rate", "16000", "--channels", "1", "--format", "s16", file.absolutePath,
            ).redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.DISCARD).start()
            Thread.sleep(200)
            if (!proc.isAlive) { file.delete(); return false }
            recorder = proc
            recordFile = file
            true
        }.getOrDefault(false)
    }

    /** RMS of the last 100 ms in the growing file, scaled so speech reads mid-range. */
    actual fun recordingLevel(): Float {
        val file = recordFile ?: return 0f
        return runCatching {
            RandomAccessFile(file, "r").use { raf ->
                val len = raf.length()
                val n = 3200L.coerceAtMost(len - WAV_HEADER)
                if (n <= 0) return 0f
                raf.seek(len - n)
                val buf = ByteArray(n.toInt())
                raf.readFully(buf)
                var sum = 0.0
                var i = 0
                while (i + 1 < buf.size) {
                    val sample = ((buf[i + 1].toInt() shl 8) or (buf[i].toInt() and 0xff)).toShort().toInt()
                    sum += sample.toDouble() * sample
                    i += 2
                }
                (sqrt(sum / (buf.size / 2)) / 32768.0 * 3.0).toFloat().coerceIn(0f, 1f)
            }
        }.getOrDefault(0f)
    }

    @Synchronized
    actual fun stopRecording(): ByteArray? {
        val proc = recorder ?: return null
        val file = recordFile
        recorder = null
        recordFile = null
        proc.destroy()
        if (!proc.waitFor(3, TimeUnit.SECONDS)) proc.destroyForcibly()
        file ?: return null
        try {
            // Under 50 ms of audio is a tap, not dictation.
            if (file.length() <= WAV_HEADER + 1600) return null
            finalizeWav(file)
            val m4a = File(file.parentFile, file.nameWithoutExtension + ".m4a")
            val encoded = runCatching {
                val ff = ProcessBuilder(
                    "ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", file.absolutePath,
                    "-c:a", "aac", "-b:a", "64k", m4a.absolutePath,
                ).redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.DISCARD).start()
                ff.waitFor(20, TimeUnit.SECONDS) && ff.exitValue() == 0 && m4a.length() > 0
            }.getOrDefault(false)
            val bytes = if (encoded) m4a.readBytes() else file.readBytes()
            m4a.delete()
            return bytes
        } finally {
            file.delete()
        }
    }

    private const val WAV_HEADER = 44L

    /** A recorder killed mid-write leaves zero chunk sizes; patch them from the file length. */
    private fun finalizeWav(file: File) {
        runCatching {
            RandomAccessFile(file, "rw").use { raf ->
                val len = raf.length()
                if (len < WAV_HEADER) return
                fun readLE(at: Long): Long {
                    raf.seek(at)
                    val b = ByteArray(4)
                    raf.readFully(b)
                    return (b[0].toLong() and 0xff) or ((b[1].toLong() and 0xff) shl 8) or
                        ((b[2].toLong() and 0xff) shl 16) or ((b[3].toLong() and 0xff) shl 24)
                }
                fun writeLE(at: Long, v: Long) {
                    raf.seek(at)
                    raf.write(byteArrayOf(v.toByte(), (v shr 8).toByte(), (v shr 16).toByte(), (v shr 24).toByte()))
                }
                if (readLE(40) != len - WAV_HEADER) {
                    writeLE(4, len - 8)
                    writeLE(40, len - WAV_HEADER)
                }
            }
        }
    }
}
