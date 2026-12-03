@file:OptIn(kotlinx.cinterop.ExperimentalForeignApi::class, kotlinx.cinterop.BetaInteropApi::class)

package online.luchik.helm.ui

import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.UIKitViewController
import androidx.compose.ui.unit.dp
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.usePinned
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import online.luchik.helm.Media
import platform.AVFoundation.*
import platform.AVKit.AVPlayerViewController
import platform.Foundation.NSData
import platform.Foundation.NSFileManager
import platform.Foundation.NSTemporaryDirectory
import platform.Foundation.NSURL
import platform.Foundation.NSUUID
import platform.Foundation.create
import platform.Foundation.writeToURL

@Composable
actual fun PlatformVideoArtifact(bytes: ByteArray, fileName: String, modifier: Modifier) {
    val suffix = remember(fileName) {
        fileName.substringAfterLast('.', "mp4").filter(Char::isLetterOrDigit).take(8).ifBlank { "mp4" }
    }
    val url = remember(bytes, suffix) {
        NSURL.fileURLWithPath(NSTemporaryDirectory() + "tiller-video-${NSUUID().UUIDString}.$suffix")
    }
    var ready by remember(url) { mutableStateOf(false) }
    var failure by remember(url) { mutableStateOf<String?>(null) }
    val controller = remember(url) { AVPlayerViewController() }
    val stopPlayback = remember(url) {
        {
            controller.player?.pause()
            controller.player?.replaceCurrentItemWithPlayerItem(null)
            failure = "Video playback stopped because another media session started."
        }
    }
    DisposableEffect(url) {
        onDispose {
            controller.player?.pause()
            controller.player?.replaceCurrentItemWithPlayerItem(null)
            controller.player = null
            Media.finishVideoPlayback(stopPlayback)
            NSFileManager.defaultManager.removeItemAtURL(url, error = null)
        }
    }
    LaunchedEffect(url) {
        try {
            // The server already authenticated and bounded these bytes. Only a
            // local file enters AVKit; no bearer or remote URL reaches the player.
            val written = withContext(Dispatchers.Default) {
                bytes.isNotEmpty() && bytes.usePinned {
                    NSData.create(bytes = it.addressOf(0), length = bytes.size.toULong())
                        .writeToURL(url, atomically = true)
                }
            }
            if (!written) { failure = "The video could not be saved for playback."; return@LaunchedEffect }
            controller.player = AVPlayer(uRL = url)
            controller.showsPlaybackControls = true
            ready = true
            // AVKit owns Play/Pause. Merely loading an artifact never starts it.
            var ownsAudio = false
            while (failure == null) {
                // Auto-loading a preview must not seize the microphone/audio
                // session. Acquire only when the user presses AVKit Play.
                if (controller.player?.rate != 0f && !ownsAudio) {
                    ownsAudio = Media.beginVideoPlayback(stopPlayback)
                    if (!ownsAudio) {
                        controller.player?.pause()
                        failure = "Video playback is unavailable while recording or while audio is in use."
                        break
                    }
                } else if (controller.player?.rate == 0f && ownsAudio) {
                    Media.finishVideoPlayback(stopPlayback)
                    ownsAudio = false
                }
                val item = controller.player?.currentItem
                if (item?.status == AVPlayerItemStatusFailed) {
                    failure = item.error?.localizedDescription ?: "The on-device video decoder could not play this file."
                    break
                }
                delay(300)
            }
        } finally {
            // Also covers cancellation during the background write, which can
            // complete after DisposableEffect has already removed the file.
            controller.player?.pause()
            Media.finishVideoPlayback(stopPlayback)
            NSFileManager.defaultManager.removeItemAtURL(url, error = null)
        }
    }
    when {
        failure != null -> ArtifactFailure(failure!!)
        !ready -> ArtifactLoading("video player")
        else -> UIKitViewController(factory = { controller }, modifier = modifier.height(224.dp))
    }
}

@Composable
actual fun PlatformModelArtifact(bytes: ByteArray, fileName: String, modifier: Modifier) {
    ArtifactFailure("Interactive 3D preview is currently available in the Android app.")
}
