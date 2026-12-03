package online.luchik.helm.net

import kotlinx.serialization.json.jsonObject
import online.luchik.helm.state.bool
import online.luchik.helm.state.long
import online.luchik.helm.state.str

/**
 * The wire format of `/api/events`, shared by the app's own stream and the background alert
 * listener so both read the helm the same way.
 */

/** One server-sent event frame: its `event:` name ("message" when unnamed), `data:` and `id:`. */
data class SseFrame(val event: String, val data: String, val id: String?)

/**
 * Line-at-a-time frame assembly for the subset of SSE the helm writes. A frame ends at a blank
 * line; `:` lines are keepalive comments. Named frames (`event: ready`, `event: ping`) used to be
 * read as unnamed ones, which only worked because their data happened to carry no `method`.
 */
class SseFrames {
    private var event: String? = null
    private var id: String? = null
    private val data = StringBuilder()

    /** Feed one line (without its terminator); returns the frame a blank line completes. */
    fun line(line: String): SseFrame? {
        if (line.isEmpty()) {
            val frame = if (event == null && data.isEmpty()) null else SseFrame(event ?: "message", data.toString(), id)
            event = null
            id = null
            data.clear()
            return frame
        }
        if (line.startsWith(":")) return null
        val field = line.substringBefore(':')
        // The spec strips one leading space from the value.
        val value = line.substringAfter(':', "").removePrefix(" ")
        when (field) {
            "event" -> event = value
            "data" -> {
                if (data.isNotEmpty()) data.append('\n')
                data.append(value)
            }
            "id" -> id = value
        }
        return null
    }
}

/**
 * The helm's `ready` frame: where its event counter stands, which boot it is (C1), and whether the
 * cursor this client presented is stale. Older helms send only `seq`.
 */
data class StreamReady(val seq: Long, val bootId: String?, val resync: Boolean)

fun parseStreamReady(data: String): StreamReady? = runCatching {
    val body = json.parseToJsonElement(data).jsonObject
    StreamReady(body.long("seq") ?: 0L, body.str("bootId")?.takeIf { it.isNotBlank() }, body.bool("resync") == true)
}.getOrNull()

/**
 * The `Last-Event-ID` replay cursor. Event seq restarts at 0 on every helm boot, so a cursor kept
 * across a restart asked the new boot to skip everything up to the old high-water mark — events
 * silently lost. The ready frame says which boot this is; any sign of a new one (a different
 * `bootId`, `resync: true`, or on an older helm the counter going backwards) moves the cursor to
 * the new boot and tells the caller its state may be missing events.
 */
class StreamCursor(lastSeq: Long = 0L, bootId: String? = null) {
    var lastSeq: Long = lastSeq
        private set
    var bootId: String? = bootId
        private set

    /** Apply a ready frame. True when the caller must resync whatever state it holds. */
    fun ready(frame: StreamReady): Boolean {
        val newBoot = frame.bootId != null && bootId != null && frame.bootId != bootId
        val counterReset = frame.seq < lastSeq
        val stale = frame.resync || newBoot || counterReset
        // A first connection starts at the helm's current position too, so a drop before the
        // first event still replays the gap instead of reconnecting with no cursor at all.
        if (stale || lastSeq == 0L) lastSeq = frame.seq
        frame.bootId?.let { bootId = it }
        return stale
    }

    /** An event arrived; replay resumes after the highest seq seen. */
    fun seen(seq: Long) {
        if (seq > lastSeq) lastSeq = seq
    }

    /**
     * A ready frame another cursor already judged ([stale]: see [ready]) — the app stream's
     * applied-events cursor follows its reader's verdict in stream order, after the events read
     * before that frame were applied.
     */
    fun follow(frame: StreamReady, stale: Boolean) {
        if (stale || lastSeq == 0L) lastSeq = frame.seq
        frame.bootId?.let { bootId = it }
    }
}

/**
 * `seq:bootId`, the form the away listener persists. Its cursor used to live only in memory, so a
 * process the system killed came back with none and the helm replayed nothing of the gap.
 */
fun StreamCursor.encode(): String = "$lastSeq:${bootId.orEmpty()}"

/** The inverse of [encode]; anything unreadable is a fresh cursor (a first connection). */
fun decodeStreamCursor(raw: String?): StreamCursor {
    val seq = raw?.substringBefore(':')?.toLongOrNull()?.takeIf { it >= 0 } ?: return StreamCursor()
    return StreamCursor(seq, raw.substringAfter(':', "").takeIf { it.isNotBlank() })
}
