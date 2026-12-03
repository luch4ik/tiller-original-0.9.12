package online.luchik.helm.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.ui.Alignment
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.awt.SwingPanel
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import javafx.application.Platform
import javafx.embed.swing.JFXPanel
import javafx.scene.Scene
import javafx.scene.layout.StackPane
import javafx.scene.media.Media
import javafx.scene.media.MediaPlayer
import javafx.scene.media.MediaView
import javafx.scene.paint.Color as FxColor
import androidx.compose.ui.graphics.Color
import javafx.util.Duration
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withContext
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.swing.SwingUtilities

/** JavaFX owns decoder/audio/seek on its thread; Swing only hosts the surface.
 * Only already-authenticated local bytes reach the player, never credentials.
 *
 * The scene is the picture and nothing else: JavaFX controls embedded through a
 * JFXPanel came up as blank grey blocks (no user-agent stylesheet, no glyphs), so
 * the transport lives in Compose beneath the surface — the same glyph row the
 * Android player has. State crosses to Compose on the AWT thread. */
private class DesktopVideo : JFXPanel() {
    private val closed = AtomicBoolean(false)
    private val player = AtomicReference<MediaPlayer?>()

    /** Position and duration in seconds, playing flag, muted flag — delivered on the AWT thread. */
    var onState: (position: Double, duration: Double, playing: Boolean, muted: Boolean) -> Unit = { _, _, _, _ -> }

    private fun publish(playback: MediaPlayer) {
        val pos = playback.currentTime.toSeconds()
        val dur = playback.totalDuration?.toSeconds()?.takeIf { it.isFinite() && it > 0 } ?: 0.0
        val playing = playback.status == MediaPlayer.Status.PLAYING
        val muted = playback.isMute
        SwingUtilities.invokeLater { if (!closed.get()) onState(pos, dur, playing, muted) }
    }

    fun load(uri: String, onFailure: () -> Unit) = Platform.runLater {
        if (closed.get()) return@runLater
        try {
            val media = Media(uri)
            val playback = MediaPlayer(media)
            player.set(playback)
            playback.isAutoPlay = false
            media.setOnError { SwingUtilities.invokeLater(onFailure) }
            playback.setOnError { SwingUtilities.invokeLater(onFailure) }
            val view = MediaView(playback).apply { isPreserveRatio = true }
            val surface = StackPane(view).apply { style = "-fx-background-color: black;" }
            view.fitWidthProperty().bind(surface.widthProperty())
            view.fitHeightProperty().bind(surface.heightProperty())
            playback.setOnReady { publish(playback) }
            playback.setOnPlaying { publish(playback) }
            playback.setOnPaused { publish(playback) }
            playback.setOnEndOfMedia { playback.pause(); playback.seek(playback.totalDuration); publish(playback) }
            playback.currentTimeProperty().addListener { _, _, _ -> publish(playback) }
            scene = Scene(surface, 480.0, 270.0, FxColor.BLACK)
        } catch (_: Exception) { SwingUtilities.invokeLater(onFailure) }
    }

    fun toggle() = Platform.runLater {
        val playback = player.get() ?: return@runLater
        if (playback.status == MediaPlayer.Status.PLAYING) playback.pause()
        else {
            if (playback.currentTime >= playback.totalDuration) playback.seek(Duration.ZERO)
            playback.play()
        }
    }

    fun seekFraction(fraction: Double) = Platform.runLater {
        val playback = player.get() ?: return@runLater
        val dur = playback.totalDuration?.toSeconds() ?: return@runLater
        if (dur.isFinite() && dur > 0) { playback.seek(Duration.seconds(dur * fraction.coerceIn(0.0, 1.0))); publish(playback) }
    }

    fun toggleMute() = Platform.runLater {
        val playback = player.get() ?: return@runLater
        playback.isMute = !playback.isMute
        publish(playback)
    }

    fun close(after: () -> Unit) {
        closed.set(true)
        Platform.runLater {
            try { player.getAndSet(null)?.dispose(); scene = null }
            finally { after() }
        }
    }
}

@Composable
actual fun PlatformVideoArtifact(bytes: ByteArray, fileName: String, modifier: Modifier) {
    var panel by remember(bytes, fileName) { mutableStateOf<DesktopVideo?>(null) }
    var failed by remember(bytes, fileName) { mutableStateOf(false) }
    val file = remember(bytes, fileName) { AtomicReference<java.nio.file.Path?>() }
    val disposed = remember(bytes, fileName) { AtomicBoolean(false) }
    LaunchedEffect(bytes, fileName) {
        try {
            // Must finish before constructing JFXPanel on Compose's event thread.
            DesktopFxRuntime.awaitReady()
            withContext(Dispatchers.IO) {
                val suffix = fileName.substringAfterLast('.', "mp4").filter(Char::isLetterOrDigit).take(8)
                val temp = Files.createTempFile("tiller-video-", ".$suffix")
                try {
                    Files.write(temp, bytes)
                    file.set(temp)
                } finally { if (disposed.get()) Files.deleteIfExists(temp) }
            }
            if (!disposed.get()) {
                val host = DesktopVideo()
                panel = host
                host.load(file.get()!!.toUri().toString()) { if (!disposed.get()) failed = true }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) { if (!disposed.get()) failed = true }
    }
    DisposableEffect(bytes, fileName) {
        onDispose {
            disposed.set(true)
            val cleanup = { file.getAndSet(null)?.let { runCatching { Files.deleteIfExists(it) } }; Unit }
            panel?.close(cleanup) ?: cleanup()
        }
    }
    when {
        failed -> ArtifactFailure("This desktop decoder could not play the video. Try the web player or download the original.")
        panel == null -> ArtifactLoading("video player")
        else -> Column(modifier) {
            val host = panel!!
            var position by remember(host) { mutableStateOf(0.0) }
            var duration by remember(host) { mutableStateOf(0.0) }
            var playing by remember(host) { mutableStateOf(false) }
            var muted by remember(host) { mutableStateOf(false) }
            DisposableEffect(host) {
                host.onState = { p, d, pl, m -> position = p; duration = d; playing = pl; muted = m }
                onDispose { host.onState = { _, _, _, _ -> } }
            }
            Box(Modifier.fillMaxWidth().height(270.dp).clipToBounds()) {
                // Tiller overrides Compose density for fractional XWayland scaling.
                // SwingPanel divides global pixel bounds by LocalDensity; it must
                // use AWT's actual scale or players shift left/up into other panes.
                val awtScale = (host.graphicsConfiguration
                    ?: java.awt.GraphicsEnvironment.getLocalGraphicsEnvironment()
                        .defaultScreenDevice.defaultConfiguration).defaultTransform.scaleX.toFloat()
                CompositionLocalProvider(LocalDensity provides Density(awtScale)) {
                    SwingPanel(factory = { host }, modifier = Modifier.fillMaxSize().clipToBounds())
                }
            }
            // Transport in Compose: play/pause glyph, a hairline you can scrub, mono time, mute glyph.
            val fraction = if (duration > 0) (position / duration).coerceIn(0.0, 1.0).toFloat() else 0f
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    Modifier.size(32.dp).semantics { role = Role.Button; contentDescription = if (playing) "Pause $fileName" else "Play $fileName" }
                        .pressable(haptic = false) { host.toggle() },
                    contentAlignment = Alignment.Center,
                ) { StrokeIcon(if (playing) Glyph.Stop else Glyph.Play, Palette.Text, 16.dp) }
                var scrubbing by remember(host) { mutableStateOf<Float?>(null) }
                Canvas(
                    Modifier.weight(1f).height(24.dp)
                        .semantics { contentDescription = "Video position" }
                        .pointerInput(host) {
                            detectHorizontalDragGestures(
                                onDragStart = { scrubbing = (it.x / size.width).coerceIn(0f, 1f) },
                                onDragEnd = { scrubbing?.let { f -> host.seekFraction(f.toDouble()) }; scrubbing = null },
                                onDragCancel = { scrubbing = null },
                            ) { change, _ -> scrubbing = (change.position.x / size.width).coerceIn(0f, 1f) }
                        }
                        .pointerInput(host) { detectTapGestures { host.seekFraction((it.x / size.width).toDouble()) } },
                ) {
                    val f = scrubbing ?: fraction
                    val y = size.height / 2f
                    drawLine(Color.White.copy(alpha = 0.18f), Offset(0f, y), Offset(size.width, y), 2.dp.toPx(), StrokeCap.Round)
                    drawLine(Palette.Accent, Offset(0f, y), Offset(size.width * f, y), 2.dp.toPx(), StrokeCap.Round)
                    drawCircle(Palette.Text, 4.dp.toPx(), Offset(size.width * f, y))
                }
                Text(
                    "${clock(position)} / ${clock(duration)}",
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
                    color = Palette.TextFaint,
                )
                // A word, not a borrowed icon: the glyph set has no speaker.
                Text(
                    if (muted) "muted" else "mute",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (muted) Palette.Text else Palette.TextGhost,
                    modifier = Modifier.semantics { role = Role.Button; contentDescription = if (muted) "Unmute" else "Mute" }
                        .pressable(haptic = false) { host.toggleMute() }.padding(horizontal = 6.dp, vertical = 8.dp),
                )
            }
        }
    }
}

private fun clock(seconds: Double): String {
    val s = seconds.toInt().coerceAtLeast(0)
    return "%d:%02d".format(s / 60, s % 60)
}

@Composable
actual fun PlatformModelArtifact(bytes: ByteArray, fileName: String, modifier: Modifier) {
    ArtifactFailure("Interactive 3D preview is currently available in the Android app.")
}
