package online.luchik.helm.ui

import kotlinx.coroutines.CancellationException

/** Both success and failure belong to the conversation that recorded the clip. */
internal suspend fun transcribeForConversation(
    conversation: Int,
    currentConversation: () -> Int,
    transcribe: suspend () -> String,
    deliver: (Result<String>) -> Unit,
) {
    val result = try {
        Result.success(transcribe())
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (error: Exception) {
        Result.failure(error)
    }
    if (conversation == currentConversation()) deliver(result)
}

/**
 * Whether a recording sent now steers the live run instead of landing in the draft (owner
 * 2026-11-05: "allow to voice record while run runs to steer"). Files cannot ride a steer and a
 * read-only thread queues or types into its terminal instead, so those keep the review step.
 */
internal fun recordingSteers(running: Boolean, readOnly: Boolean, hasAttachments: Boolean): Boolean =
    running && !readOnly && !hasAttachments

/** A transcript and the draft it joins, one paragraph each: typed words first, then the speech. */
internal fun draftWithSpeech(draft: String, speech: String): String =
    listOf(draft.trim(), speech.trim()).filter { it.isNotBlank() }.joinToString("\n")
