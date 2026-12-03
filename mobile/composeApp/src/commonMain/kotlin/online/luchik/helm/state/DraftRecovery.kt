package online.luchik.helm.state

import kotlinx.serialization.json.*
import online.luchik.helm.Storage

/** One device-local draft, bound to its helm and conversation. Never auto-sent. */
object DraftRecovery {
    fun restore(): String = decode(Storage.get("draft.v1"), Storage.get("url"), Storage.get("threadId"))
    internal fun decode(raw: String?, url: String?, thread: String?): String = runCatching {
        val saved = Json.parseToJsonElement(raw ?: return "").jsonObject
        if (saved.str("url") == url.orEmpty() && saved.str("thread") == thread.orEmpty())
            saved.str("text").orEmpty() else ""
    }.getOrDefault("")
    fun save(text: String, thread: String?) {
        Storage.put("draft.v1", buildJsonObject {
            put("url", Storage.get("url").orEmpty())
            put("thread", thread.orEmpty())
            put("text", text)
        }.toString())
    }
}

/** Unsent drafts kept per conversation; the oldest goes first past this. */
internal const val THREAD_DRAFT_CAP = 32

/**
 * Unsent composer text, one per conversation: leaving a chat keeps what was typed in it, coming
 * back restores it, and another chat never inherits it (a model pick used to open a blank chat and
 * wipe the half-typed message). `""` keys the fresh chat. In memory only — [DraftRecovery] persists
 * the open conversation's draft. Mirrors web `switchThreadDraft`.
 */
class ThreadDrafts(private val cap: Int = THREAD_DRAFT_CAP) {
    private val drafts = LinkedHashMap<String, String>()

    val size: Int get() = drafts.size

    fun has(thread: String?): Boolean = drafts.containsKey(thread.orEmpty())

    /** The composer text for [to], keeping [text] (when it is not blank) for [from]. */
    fun switch(from: String?, to: String?, text: String): String {
        val leaving = from.orEmpty()
        drafts.remove(leaving)
        if (text.isNotBlank()) {
            drafts[leaving] = text
            while (drafts.size > cap) drafts.remove(drafts.keys.first())
        }
        return drafts.remove(to.orEmpty()).orEmpty()
    }
}
