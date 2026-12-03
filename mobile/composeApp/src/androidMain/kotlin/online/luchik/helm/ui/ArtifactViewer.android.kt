package online.luchik.helm.ui

import android.net.Uri
import android.widget.VideoView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import io.github.sceneview.Scene
import io.github.sceneview.SceneView
import io.github.sceneview.node.ModelNode
import io.github.sceneview.rememberEngine
import io.github.sceneview.rememberCameraNode
import io.github.sceneview.rememberModelLoader
import io.github.sceneview.rememberNodes
import io.github.sceneview.math.Position
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File

/** A model scaled to one unit around [MODEL_CENTER] fits in view from here, slightly above. */
private val MODEL_CAMERA_HOME = Position(0f, 1.1f, 2.4f)
private val MODEL_CENTER = Position(0f, 0f, 0f)

@Composable
private fun rememberArtifactFile(bytes: ByteArray, fileName: String): File? {
    val context = LocalContext.current
    val file by produceState<File?>(null, bytes, fileName) {
        val extension = fileName.substringAfterLast('.', "bin")
            .filter { it.isLetterOrDigit() }
            .take(8)
            .ifBlank { "bin" }
        val created = withContext(Dispatchers.IO) {
            File.createTempFile("tiller-artifact-", ".$extension", context.cacheDir).also {
                it.writeBytes(bytes)
            }
        }
        value = created
        awaitDispose { created.delete() }
    }
    return file
}

@Composable
actual fun PlatformVideoArtifact(bytes: ByteArray, fileName: String, modifier: Modifier) {
    val file = rememberArtifactFile(bytes, fileName)
    if (file == null) {
        ArtifactLoading("video player")
        return
    }

    var videoView by remember(file) { mutableStateOf<VideoView?>(null) }
    var prepared by remember(file) { mutableStateOf(false) }
    var playing by remember(file) { mutableStateOf(false) }
    var failed by remember(file) { mutableStateOf(false) }
    var positionMs by remember(file) { mutableStateOf(0) }
    var durationMs by remember(file) { mutableStateOf(0) }
    DisposableEffect(file) {
        onDispose {
            videoView?.stopPlayback()
            videoView = null
        }
    }
    LaunchedEffect(prepared, videoView) {
        while (prepared) {
            val v = videoView
            playing = v?.isPlaying == true
            if (v != null) { positionMs = v.currentPosition; durationMs = v.duration.coerceAtLeast(0) }
            delay(if (playing) 120 else 400)
        }
    }

    // No system MediaController: it is a floating popup anchored to the view and it rode over the
    // composer when a video sat near the bottom of the transcript, with grey stock buttons.
    // Tap toggles play; a hairline shows position; time sits in the corner in mono.
    Box(
        modifier
            .height(224.dp)
            .background(Color(0xFF0B0B0B))
            .semantics {
                role = Role.Button
                contentDescription = if (playing) "Pause $fileName" else "Play $fileName"
            }
            .pressable(scaleTo = 1f, haptic = false) {
                val v = videoView ?: return@pressable
                if (v.isPlaying) v.pause() else v.start()
                playing = v.isPlaying
            },
        contentAlignment = Alignment.Center,
    ) {
        AndroidView(
            factory = { context ->
                VideoView(context).also { view ->
                    videoView = view
                    view.setOnPreparedListener { player ->
                        player.isLooping = false
                        prepared = true
                        durationMs = player.duration.coerceAtLeast(0)
                        view.seekTo(1)
                    }
                    view.setOnCompletionListener { playing = false; positionMs = durationMs }
                    view.setOnErrorListener { _, _, _ ->
                        prepared = false
                        playing = false
                        failed = true
                        true
                    }
                    view.setVideoURI(Uri.fromFile(file))
                }
            },
            modifier = Modifier.fillMaxSize(),
        )
        if (failed) {
            ArtifactFailure("The on-device video decoder could not play this file.")
        } else if (!prepared) {
            ArtifactLoading("video")
        } else {
            if (!playing) {
                Box(
                    Modifier.size(50.dp).background(Color.Black.copy(alpha = 0.64f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    StrokeIcon(Glyph.Play, Color.White, 20.dp)
                }
            }
            // Position hairline along the bottom edge; the accent marks how far in we are.
            val fraction = if (durationMs > 0) (positionMs.toFloat() / durationMs).coerceIn(0f, 1f) else 0f
            androidx.compose.foundation.Canvas(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(3.dp)) {
                drawRect(Color.White.copy(alpha = 0.18f))
                drawRect(Palette.Accent, size = androidx.compose.ui.geometry.Size(size.width * fraction, size.height))
            }
            androidx.compose.material3.Text(
                text = "${clock(positionMs)} / ${clock(durationMs)}",
                color = Color.White.copy(alpha = 0.72f),
                style = androidx.compose.material3.MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
                modifier = Modifier.align(Alignment.BottomEnd).padding(end = 10.dp, bottom = 8.dp),
            )
        }
    }
}

private fun clock(ms: Int): String {
    val s = (ms / 1000).coerceAtLeast(0)
    return "%d:%02d".format(s / 60, s % 60)
}

@Composable
actual fun PlatformModelArtifact(bytes: ByteArray, fileName: String, modifier: Modifier) {
    val file = rememberArtifactFile(bytes, fileName)
    if (file == null) {
        ArtifactLoading("3D viewer")
        return
    }

    val engine = rememberEngine()
    val modelLoader = rememberModelLoader(engine)
    val nodes = rememberNodes()
    // Lighting stays SceneView's default (Scene's own parameters): the neutral
    // image-based light from its environment loader plus a directional sun.
    // Do not pass rememberEnvironment(engine): that overload builds an
    // environment with no indirect light at all, so every face the
    // straight-down sun misses renders black (the 0.9.11 regression).
    //
    // The model is scaled to one unit around the origin (below), and the
    // default camera sits at z = 1 — half a unit from its front face — so the
    // model overflowed the frame. Start the camera framed, and build the orbit
    // manipulator with the same home: it only drives the camera after the first
    // touch, from the home it was built with, so a camera moved by hand snaps
    // back to z = 1 on the first drag.
    val cameraNode = rememberCameraNode(engine) {
        position = MODEL_CAMERA_HOME
        lookAt(MODEL_CENTER)
    }
    val cameraManipulator = remember { SceneView.createDefaultCameraManipulator(MODEL_CAMERA_HOME, MODEL_CENTER) }
    var failed by remember(file) { mutableStateOf(false) }
    var loaded by remember(file) { mutableStateOf(false) }

    LaunchedEffect(file, modelLoader) {
        val instance = runCatching {
            modelLoader.loadModelInstance(Uri.fromFile(file).toString())
        }.getOrNull()
        if (instance == null) {
            failed = true
        } else {
            nodes += ModelNode(
                modelInstance = instance,
                autoAnimate = !Motion.reduced,
                scaleToUnits = 1f,
                centerOrigin = Position(0f, 0f, 0f),
            )
            loaded = true
        }
    }

    Box(
        modifier.height(268.dp).background(Color(0xFF151319)),
        contentAlignment = Alignment.Center,
    ) {
        if (!failed) {
            Scene(
                modifier = Modifier.fillMaxSize(),
                engine = engine,
                modelLoader = modelLoader,
                cameraNode = cameraNode,
                cameraManipulator = cameraManipulator,
                childNodes = nodes,
            )
        }
        when {
            failed -> ArtifactFailure("The 3D renderer could not open this model.")
            !loaded -> ArtifactLoading("3D model")
            else -> Box(
                Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .background(Color.Black.copy(alpha = 0.34f))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            ) {
                androidx.compose.material3.Text(
                    "Drag to orbit · pinch to zoom",
                    color = Color.White.copy(alpha = 0.78f),
                    style = androidx.compose.material3.MaterialTheme.typography.labelSmall,
                )
            }
        }
    }
}
