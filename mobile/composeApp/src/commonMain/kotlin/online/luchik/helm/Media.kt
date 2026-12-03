package online.luchik.helm

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/** Resource cleanup must not depend on composition disposal. */
object MediaLifecycle {
    var interruptions by mutableStateOf(0)
        private set
    fun backgrounded() {
        AssistantPlatform.stopSpeaking()
        Media.stopRecording()
        Media.stopAudio()
        interruptions++
    }
}

fun usableTranscription(text: String): String? = text.trim().takeIf { it.any(Char::isLetterOrDigit) }

/** A file the human picked from the platform's own chooser. */
class PickedFile(val name: String, val bytes: ByteArray)

const val MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
const val MAX_ATTACHMENT_BATCH_BYTES = 50 * 1024 * 1024
const val MAX_ATTACHMENT_COUNT = 20

/** Cancellation is empty; failed reads are reported rather than silently dropped. */
data class FilePickResult(val files: List<PickedFile> = emptyList(), val errors: List<String> = emptyList())

internal fun compatiblePhotoName(name: String): String =
    if (name.substringAfterLast('.', "").lowercase() in setOf("heic", "heif")) name.substringBeforeLast('.') + ".jpg" else name

fun attachmentSizeError(name: String, size: Long): String? = when {
    size == 0L -> "$name is empty."
    size > MAX_ATTACHMENT_BYTES -> "$name exceeds the 25 MiB attachment limit."
    else -> null
}

/** One call recording the platform already holds. */
class RecordingMeta(
    val id: String,
    val name: String,
    val addedAt: Long,      // epoch seconds
    val durationMs: Long,
    val sizeBytes: Long,
) {
    /** "Call recording Dana Kitchen_250828_141530.m4a" → "Dana Kitchen". */
    val contact: String = run {
        var base = name.substringBeforeLast('.')
        for (prefix in listOf("Call recording ", "Call_", "Call ", "통화 녹음 ", "הקלטת שיחה ")) {
            if (base.startsWith(prefix)) {
                base = base.removePrefix(prefix)
                break
            }
        }
        // trailing _YYMMDD_HHMMSS (Samsung) or _epoch — strip numeric tails
        base.split('_').dropLastWhile { it.isNotEmpty() && it.all(Char::isDigit) }
            .joinToString("_").trim().ifEmpty { base }
    }
}

/**
 * Platform media plumbing: pickers, a one-slot audio player, a dictation
 * recorder. Everything is callback-shaped because the platforms are —
 * results may arrive on any thread.
 */
expect object Media {
    /** Unfiltered system document picker with multiple selection. */
    fun pickFiles(onResult: (FilePickResult) -> Unit)
    fun pickImages(onResult: (FilePickResult) -> Unit)
    fun takePhoto(onResult: (FilePickResult) -> Unit)

    /** System picker for an audio file (call recordings included). */
    fun pickAudio(onResult: (PickedFile?) -> Unit)

    /**
     * All call recordings on the device, newest first. Empty result may mean
     * "permission missing" — a system request is raised; call again after.
     */
    fun listCallRecordings(onResult: (List<RecordingMeta>) -> Unit)

    /** Load one listed recording's bytes. */
    fun loadRecording(id: String, name: String, onResult: (PickedFile?) -> Unit)

    /** System picker for a photo. */
    fun pickImage(onResult: (PickedFile?) -> Unit)

    /** Play a short clip (mp3/m4a bytes). Replaces whatever was playing. */
    fun playAudio(bytes: ByteArray, onDone: () -> Unit)

    fun stopAudio()

    /**
     * Begin a dictation recording. Returns false when the platform can't
     * (permission missing — a request is raised — or no recorder here).
     */
    fun startRecording(): Boolean
    fun recordingLevel(): Float

    /** Stop and return AAC/M4A or PCM/WAV bytes, or null if nothing usable landed. */
    fun stopRecording(): ByteArray?
}
