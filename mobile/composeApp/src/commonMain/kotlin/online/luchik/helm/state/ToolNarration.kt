package online.luchik.helm.state

import androidx.compose.runtime.mutableStateOf
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import online.luchik.helm.Monitor
import online.luchik.helm.net.HelmClient

/** What the small model sees for one tool step; bounded by the helm. */
data class NarrationInput(val id: String, val type: String, val tool: String, val args: String, val output: String, val status: String) {
    /** Re-narrated when the status changes or the output grows, never per frame. */
    val key get() = listOf(id, status, type, tool, args.take(1200), output.take(1600)).joinToString("\u0000")
}
data class Narration(val doing: String, val done: String)

private val TOOL_TYPES = setOf("commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall")

/** Defense in depth before clipping or sending tool material to the narrator. */
internal fun redactNarration(text: String): String = text
    .replace(Regex("-----BEGIN [^-]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)"), "[private key removed]")
    .replace(Regex("(?i)\\b(?:authorization|proxy-authorization|cookie|set-cookie)\\s*[:=]\\s*[^\\r\\n]+"), "[redacted header]")
    .replace(Regex("(?i)\\b[a-z0-9_]*(?:api[_-]?key|secret|token|password|passwd|credential)[a-z0-9_]*[\"']?\\s*[:=]\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s,;}]+)"), "[redacted credential]")
    .replace(Regex("(?i)\\bBearer\\s+[a-z0-9._~+/=-]+"), "Bearer [redacted]")
    .replace(Regex("(?i)\\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{20,}|AKIA[A-Z0-9]{16})\\b"), "[redacted]")
    .replace(Regex("https?://[^\\s/@]+:[^\\s/@]+@"), "https://[redacted]@")

fun narrationStatus(item: ItemState): String {
    val raw = item.status
    val exit = (item.raw?.get("exitCode") as? JsonPrimitive)?.intOrNull
    return when {
        raw == "inProgress" || raw == "running" -> "running"
        raw == "failed" || (exit != null && exit != 0) || item.raw?.get("success") == JsonPrimitive(false) -> "failed"
        raw == "completed" || raw == "done" -> "completed"
        raw == "declined" -> "declined"
        else -> "unknown"
    }
}
/** Bound serialization too: large structured tool results must never be copied in full. */
private fun textOf(value: JsonElement?): String = buildString {
    fun appendValue(part: JsonElement?, depth: Int = 0) {
        if (length >= 4_000 || depth > 20) return
        fun bounded(text: String) { append(text.take((4_000 - length).coerceAtLeast(0))) }
        when (part) {
            null, JsonNull -> Unit
            is JsonPrimitive -> bounded(part.contentOrNull ?: "")
            is JsonArray -> for (entry in part) {
                if (length >= 4_000) break
                if (isNotEmpty()) bounded(" ")
                appendValue(entry, depth + 1)
            }
            is JsonObject -> if (part["text"] != null) appendValue(part["text"], depth + 1)
                else for ((key, entry) in part) {
                    if (length >= 4_000) break
                    bounded("$key: "); appendValue(entry, depth + 1); bounded(" ")
                }
        }
    }
    appendValue(value)
}

fun narrationInput(item: ItemState): NarrationInput? {
    if (item.type !in TOOL_TYPES) return null
    val status = narrationStatus(item)
    val raw = item.raw
    val input = when (item.type) {
        "commandExecution" -> NarrationInput(item.id, item.type, "shell", textOf(raw?.get("command")), if (status == "running") "" else item.output, status)
        "fileChange" -> NarrationInput(item.id, item.type, "edit",
            (raw?.get("changes") as? JsonArray)?.joinToString("\n") { c -> ((c as? JsonObject)?.let { (it.str("kind") ?: "edit") + " " + (it.str("path") ?: "") } ?: "").trim() } ?: "",
            if (status == "running") "" else status, status)
        else -> NarrationInput(item.id, item.type, raw?.str("tool") ?: raw?.str("name") ?: "tool", textOf(raw?.get("arguments")), if (status == "running") "" else textOf(raw?.get("result")), status)
    }
    return input.copy(args = redactNarration(input.args.take(4_000)).take(1200), output = redactNarration(input.output.take(4_000)).take(1600))
}

/** A search names what it looked for: the query is the useful part of the row, not "Search finished". */
private fun searchQuery(value: JsonElement?): String {
    val obj = when (value) {
        is JsonObject -> value
        is JsonPrimitive -> value.contentOrNull?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        else -> null
    } ?: return ""
    val q = (obj["query"] ?: obj["q"] ?: obj["pattern"]) as? JsonPrimitive ?: return ""
    val one = redactNarration((q.contentOrNull ?: return "").take(4_000)).replace(Regex("\\s+"), " ").trim()
    return if (one.length > 60) one.take(59) + "…" else one
}

/** Shown until the model answers, and when the lane is down. */
fun fallbackNarration(item: ItemState, input: NarrationInput? = narrationInput(item)): Narration {
    if (input == null) return Narration("", "")
    val tool = input.tool.lowercase()
    val query = if ("search" in tool) searchQuery(item.raw?.get("arguments")) else ""
    val (doing, done) = when {
        query.isNotEmpty() -> "Searching “$query”" to "Searched “$query”"
        "skill" in tool -> "Loading skill guidance" to "Skill guidance loaded"
        "search" in tool -> "Searching" to "Search finished"
        item.type == "fileChange" || "patch" in tool || "write" in tool || "replace" in tool -> "Updating files" to "File operation finished"
        "read" in tool -> "Reading files" to "Read finished"
        item.type == "commandExecution" || "terminal" in tool || "exec" in tool || "shell" in tool -> "Running command" to "Command finished"
        "process" in tool -> "Checking background task" to "Background check returned"
        "video" in tool || "image" in tool || "generat" in tool -> "Running media tool" to "Media tool returned"
        "browser" in tool || "web" in tool -> "Using browser" to "Browser step finished"
        else -> "Running tool" to "Tool finished"
    }
    return Narration(doing, when { input.status == "failed" -> "Failed"; item.status == "declined" -> "Declined"; input.status == "running" -> ""; input.status == "unknown" -> "Tool status unavailable"; else -> done })
}

/**
 * Batches narration requests (12 per call, 700 ms debounce), remembers answers
 * per item and status, keeps the previous line steady while a new status loads.
 */
object ToolNarration {
    private val stores = mutableMapOf<HelmClient, NarrationStore>()
    private val lock = Monitor()
    fun narrationFor(client: HelmClient, input: NarrationInput?): Narration? =
        lock.with { stores.getOrPut(client) { NarrationStore(client) } }.narrationFor(input)
    fun clear(client: HelmClient) { lock.with { stores.remove(client) }?.close() }
}

private class NarrationStore(private val client: HelmClient) {
    private val answers = LinkedHashMap<String, androidx.compose.runtime.MutableState<Narration?>>()
    private val lastAnswers = HashMap<String, Narration>()
    private val asked = HashSet<String>()
    private val queue = LinkedHashMap<String, NarrationInput>()
    private val failed = HashSet<String>()
    private val attempts = HashMap<String, Int>()
    private val lock = Monitor()
    private var flusher: Job? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    fun narrationFor(input: NarrationInput?): Narration? {
        if (input == null) return null
        val answer = lock.with { answers.getOrPut(input.key) { mutableStateOf(lastAnswers[input.id]) } }
        if (answer.value != null && lock.with { lastAnswers[input.key] != null }) return answer.value
        lock.with {
            if (queue.size < 120 && input.key !in failed && asked.add(input.key)) {
                queue[input.key] = input
                if (flusher?.isActive != true) flusher = scope.launch { delay(700); flush() }
            }
        }
        return answer.value
    }

    private suspend fun flush() {
        while (true) {
            val batch = lock.with { val taken = queue.entries.take(12).map { it.key to it.value }; taken.forEach { queue.remove(it.first) }; taken }
            if (batch.isEmpty()) { lock.with { flusher = null }; return }
            val result = runCatching {
                client.narrateTools(buildJsonArray {
                    for ((_, input) in batch) add(buildJsonObject {
                        put("id", input.id); put("type", input.type); put("tool", input.tool); put("args", input.args); put("output", input.output); put("status", input.status)
                    })
                })["narration"]?.jsonObject
            }.getOrNull()
            currentCoroutineContext().ensureActive()
            for ((key, input) in batch) {
                val row = result?.get(input.id)?.jsonObject
                val doing = row?.str("doing")?.trim().orEmpty()
                if (doing.isNotEmpty()) {
                    val narration = Narration(redactNarration(doing.take(4_000)), redactNarration(row?.str("done")?.trim().orEmpty().take(4_000)))
                    lock.with {
                        lastAnswers[input.id] = narration
                        lastAnswers[key] = narration
                        answers.getOrPut(key) { mutableStateOf(null) }.value = narration
                    }
                }
                else {
                    val attempt = lock.with {
                        failed.add(key)
                        ((attempts[key] ?: 0) + 1).also { attempts[key] = it }
                    }
                    // A temporary disconnect must not permanently erase summaries.
                    // Retry autonomously, at most twice, never on every render.
                    if (attempt < 3) scope.launch {
                        delay(30_000L * attempt)
                        lock.with {
                            failed.remove(key)
                            if (queue.size < 120 && asked.add(key)) {
                                queue[key] = input
                                if (flusher?.isActive != true) flusher = scope.launch { flush() }
                            }
                        }
                    }
                }
                lock.with { asked.remove(key) }
            }
            lock.with { while (answers.size > 2000) { val key = answers.keys.first(); answers.remove(key); lastAnswers.remove(key) }; if (lastAnswers.size > 4000) lastAnswers.clear() }
            lock.with { if (failed.size > 2000) { failed.clear(); attempts.clear() } }
            if (lock.with { if (queue.isEmpty()) { flusher = null; true } else false }) return
            delay(700)
        }
    }
    fun close() { scope.cancel(); lock.with { queue.clear(); asked.clear(); failed.clear(); attempts.clear(); answers.clear(); lastAnswers.clear() } }
}
