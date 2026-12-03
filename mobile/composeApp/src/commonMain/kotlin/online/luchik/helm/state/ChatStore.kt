package online.luchik.helm.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmEvent

/**
 * One transcript item. Hot streaming fields (text, reasoning parts, command
 * output, status) live in snapshot state so a delta invalidates exactly one
 * row; everything cold stays in `raw` for renderers to pull lazily — the web
 * client's habit of never fighting the schema.
 */
class ItemState(val id: String, type: String, raw: JsonObject?) {
    var type by mutableStateOf(type)

    /** Last full item payload — cold fields (changes, arguments, paths…). */
    var raw by mutableStateOf(raw)

    /** agentMessage / plan streaming body. */
    var text by mutableStateOf(raw?.str("text") ?: "")

    /** reasoning parts, streamed by contentIndex. */
    val summary = mutableStateListOf<String>()
    val content = mutableStateListOf<String>()

    /** commandExecution aggregated output. */
    var output by mutableStateOf(raw?.str("aggregatedOutput") ?: "")

    var status by mutableStateOf(raw?.str("status"))
    var updatedAtMs by mutableStateOf(raw?.long("updatedAtMs"))
    var completedAtMs by mutableStateOf(raw?.long("completedAtMs"))

    /**
     * Turn that produced this item — "fork from here" cuts on it. Snapshot
     * state: an optimistic echo is stamped when its turn starts, and the
     * bubble's delivery label has to follow.
     */
    var turnId by mutableStateOf<String?>(null)
    /** A turn's outcome is separate from an individual tool's status. */
    var turnStatus by mutableStateOf<String?>(null)

    var steered by mutableStateOf(false)
    var steerDelivery by mutableStateOf<String?>(null)

    /**
     * A row this client pasted into a laptop terminal (`turn/terminal-send`):
     * sending → sent (RPC accepted) → delivered (the helm's echo or the
     * transcript row folded into it), or failed (RPC refused; tap to retry).
     * Null for every other user row.
     */
    var terminalDelivery by mutableStateOf<String?>(null)

    /** Reply provenance ("model · provider"), stamped when the turn completes. */
    var footer by mutableStateOf<String?>(null)
    /** Total turn duration, attached only to its final reply. */
    var elapsedMs by mutableStateOf<Long?>(null)

    init {
        raw?.let(::absorbParts)
    }

    private fun absorbParts(item: JsonObject) {
        (item["summary"] as? JsonArray)?.let { parts ->
            summary.clear()
            parts.forEach { summary.add((it as? kotlinx.serialization.json.JsonPrimitive)?.content ?: "") }
        }
        (item["content"] as? JsonArray)?.let { parts ->
            // reasoning content is a string array; message content is part
            // objects — only absorb the string shape here.
            if (type == "reasoning") {
                content.clear()
                parts.forEach { content.add((it as? kotlinx.serialization.json.JsonPrimitive)?.content ?: "") }
            }
        }
    }

    /** Full upsert from item/started|updated|completed or hydration. */
    fun merge(item: JsonObject) {
        raw = item
        item.str("type")?.let { type = it }
        item.str("text")?.let { text = it }
        item.str("aggregatedOutput")?.let { output = it }
        status = item.str("status") ?: status
        item.long("updatedAtMs")?.let { updatedAtMs = it }
        item.long("completedAtMs")?.let { completedAtMs = it }
        absorbParts(item)
    }

    /** Merge a live row into a hydrated row without letting the snapshot roll
     * streaming text/status backwards. The live object can also be an
     * optimistic `local-*` row, in which case its cold payload is null. */
    fun mergeLive(live: ItemState) {
        if (live.raw != null) {
            raw = JsonObject((raw ?: JsonObject(emptyMap())) + live.raw!!)
        }
        if (live.type != "unknown") type = live.type
        if (live.text.isNotEmpty()) text = live.text
        if (live.output.isNotEmpty()) output = live.output
        if (live.status != null) status = live.status
        live.updatedAtMs?.let { updatedAtMs = it }
        live.completedAtMs?.let { completedAtMs = it }
        if (live.summary.isNotEmpty()) {
            summary.clear(); summary.addAll(live.summary)
        }
        if (live.content.isNotEmpty()) {
            content.clear(); content.addAll(live.content)
        }
        if (live.steered) steered = true
        live.steerDelivery?.let { steerDelivery = it }
        live.terminalDelivery?.let { terminalDelivery = it }
        live.footer?.let { footer = it }
        live.elapsedMs?.let { elapsedMs = it }
        live.turnStatus?.let { turnStatus = it }
    }

    fun appendPart(key: String, index: Int, delta: String) {
        val parts = if (key == "summary") summary else content
        while (parts.size <= index) parts.add("")
        parts[index] = parts[index] + delta
    }
}

data class EngineDown(val code: Int?)

/**
 * `tiller/turnStalled` (C4): the helm saw no event on this turn for [silentForMs] when it said so.
 * [alive]: its gateway still reports the run in flight (compressing context, reading photos) —
 * still working, never stopped for silence; the owner's Stop is the way out.
 */
data class TurnStall(val turnId: String?, val silentForMs: Long, val receivedAt: Long, val alive: Boolean = false) {
    /** The helm's silence carried forward to [now]. */
    fun silentFor(now: Long): Long = silentForMs + (now - receivedAt).coerceAtLeast(0)
}

/**
 * Where a user message stands on its way to an answer. `Sending` is the
 * optimistic echo nobody has acknowledged; `Sent` means its turn is running;
 * `Failed` means the turn that carried it ended in failure (or the send never
 * got a turn at all); `Done` is an answered bubble — it stays clean.
 */
enum class DeliveryStage { Sending, Sent, Failed, Done }

/**
 * The transcript state machine — the web reducer (`store.ts`) re-expressed on
 * Compose snapshot state. Every thread-scoped event is filtered by threadId so
 * a turn driven from another client can't hijack the open transcript.
 */
class ChatStore {
    val items = mutableStateListOf<ItemState>()
    private val pos = HashMap<String, ItemState>()

    var threadId by mutableStateOf<String?>(null)
    var threadName by mutableStateOf<String?>(null)
    /** Concrete engine/model serving this thread (for example Claude · Opus 5). */
    var routeLabel by mutableStateOf<String?>(null)
    var cwd by mutableStateOf<String?>(null)
    var running by mutableStateOf(false)
    var activeTurnId by mutableStateOf<String?>(null)
    /** Wall-clock ms when the running turn started — drives the elapsed timer. */
    var turnStartedAt by mutableStateOf<Long?>(null)
    var lastActivityAt by mutableStateOf<Long?>(null)
    /**
     * Read-only (terminal-owned) thread: wall-clock ms of the last `item/started|completed`
     * event the helm's transcript watch pushed for it — "the transcript is
     * updating". Null until the first one and after a reset.
     */
    var liveActivityAt by mutableStateOf<Long?>(null)
    /**
     * The send left and nothing has answered it yet — no `turn/started`, no item. The status line
     * reads "Sending…" until something does.
     */
    var awaitingTurn by mutableStateOf(false)
    /**
     * Last evidence the run is moving: a turn or item event, or the moment this client began
     * watching it (a send, a reconnect, a thread opened mid-run). The status line's quiet clock
     * runs from here. Keepalives and pings never move it.
     */
    var progressAt by mutableStateOf<Long?>(null)
    /** The helm's `tiller/turnStalled` for the running turn; the next turn event retires it. */
    var stall by mutableStateOf<TurnStall?>(null)
    /**
     * A mid-turn correction the run ended without delivering (`tiller/steerUndelivered`): its
     * words, waiting to be edited and sent as a new message. Cleared when that happens or the
     * conversation changes.
     */
    var undeliveredSteer by mutableStateOf<String?>(null)
    /** When the operator asked the running turn to stop; cleared once the turn settles. */
    var stopRequestedAt by mutableStateOf<Long?>(null)
    /** Turns settled here without the engine's word ([settleLocally]); their late completion is not the live run's. */
    private val abandonedTurns = HashSet<String>()
    /** Wall clock, swappable in tests so the terminal-echo window is deterministic. */
    internal var clock: () -> Long = { nowMs() }
    /** Item currently producing output — earns focus. */
    var activeItemId by mutableStateOf<String?>(null)
    /** Transient stream-retry message (`willRetry: true`) — not a notice. */
    var retrying by mutableStateOf<String?>(null)
    var notice by mutableStateOf<Notice?>(null)
    var usage by mutableStateOf<Usage?>(null)
    var hydrating by mutableStateOf(false)
    var engineDown by mutableStateOf<EngineDown?>(null)
    /** Claude session live in another terminal — a watched, read-only view. */
    var readOnly by mutableStateOf(false)
    /** Messages waiting for that terminal to let go. */
    val queued = mutableStateListOf<QueuedMessage>()
    /** Explicit, best-effort terminal injection capability. */
    var terminal by mutableStateOf<TerminalInfo?>(null)
    /** Where the hydrated tail begins — items before it enter with no spring. */
    var tailStart by mutableStateOf(0)
    /**
     * Request counter, bumped by the operator's own sends (send, steer,
     * terminal, pinned): the screen scrolls to the newest row even when they
     * were reading further up. Rows other clients produce only count as unseen.
     */
    var jumpToLatest by mutableIntStateOf(0)

    fun byId(id: String): ItemState? = pos[id]

    private fun append(item: ItemState) {
        items.add(item)
        pos[item.id] = item
    }

    /**
     * Insert or replace in place. An echoed user message (matched by
     * `clientId`) replaces its optimistic twin instead of duplicating it.
     */
    fun upsert(item: JsonObject, turnId: String? = null): ItemState? {
        val id = item.str("id") ?: return null
        if (item.str("type") == "userMessage") dropAbsorbed(item, id)
        pos[id]?.let { existing ->
            existing.merge(item)
            if (turnId != null) existing.turnId = turnId
            return existing
        }
        val clientId = item.str("clientId")
        if (clientId != null && item.str("type") == "userMessage") {
            // The optimistic twin — or, after a hydration re-keyed it, the row a
            // terminal write of ours already folded into, or any row already carrying this clientId.
            val local = pos.remove("local-$clientId")
                ?: terminalEchoes.firstOrNull { it.clientId == clientId }?.row
                ?: items.lastOrNull { it.type == "userMessage" && it.raw?.str("clientId") == clientId }
            if (local != null) {
                local.merge(item)
                if (turnId != null) local.turnId = turnId
                pos[id] = local
                // The helm's immediate `terminalInjected` echo: the paste landed.
                if (local.terminalDelivery != null) local.terminalDelivery = "delivered"
                return local
            }
        }
        if (item.str("type") == "userMessage") {
            // Second key for terminal writes: the transcript row an older helm
            // emits carries no clientId, only the same text a moment later.
            foldTerminalEcho(item)?.let { row ->
                if (turnId != null) row.turnId = turnId
                pos[id] = row
                return row
            }
        }
        val fresh = ItemState(id, item.str("type") ?: "unknown", item)
        fresh.turnId = turnId
        fresh.steered = item.bool("steered") == true
        append(fresh)
        return fresh
    }

    fun pushLocal(item: ItemState) {
        pos[item.id]?.let { return }
        append(item)
    }

    /**
     * A row that took other writes in (`absorbedIds` / `absorbedClientIds`: pastes the terminal merged
     * into one prompt) replaces them — their rows go, whatever key they are known by now.
     */
    private fun dropAbsorbed(item: JsonObject, keep: String) {
        val ids = item.strings("absorbedIds")
        val clients = item.strings("absorbedClientIds").toHashSet()
        if (ids.isEmpty() && clients.isEmpty()) return
        val doomed = HashSet<ItemState>()
        ids.forEach { id -> pos[id]?.let(doomed::add) }
        if (clients.isNotEmpty()) items.forEach { row -> if (clientIdOf(row)?.let { it in clients } == true) doomed += row }
        pos[keep]?.let(doomed::remove)
        doomed.retainAll { it.type == "userMessage" }
        if (doomed.isNotEmpty()) removeRows(doomed)
    }

    /** Take rows out of the transcript and every index that names them. */
    private fun removeRows(doomed: Set<ItemState>) {
        // Hydrated rows sit before tailStart; the boundary moves with them.
        val hydratedGone = items.withIndex().count { (index, row) -> index < tailStart && row in doomed }
        // A swapped echo keeps its `local-*` id but is keyed by the server id.
        pos.entries.removeAll { it.value in doomed }
        terminalEchoes.removeAll { it.row in doomed }
        items.removeAll(doomed)
        if (activeItemId != null && doomed.any { it.id == activeItemId }) activeItemId = null
        tailStart = (tailStart - hydratedGone).coerceAtLeast(0)
    }

    // ------------------------------------------------------- terminal echoes

    /**
     * A user row this client pasted into a laptop terminal. Kept for the
     * thread's lifetime so the helm's echo (by clientId), the transcript row an
     * older helm emits (same text within [TERMINAL_ECHO_WINDOW_MS]) and every
     * later hydration fold into this one row instead of showing it twice.
     */
    private class TerminalEcho(var row: ItemState, val clientId: String, val text: String, val at: Long) {
        /** A transcript row has been folded in — no further text matches. */
        var matched = false
    }

    private val terminalEchoes = ArrayList<TerminalEcho>()

    /**
     * The optimistic row for a terminal write, shown before the RPC leaves the
     * phone. `steered` rows render as the slim mid-turn bubble (SteeredBubble)
     * and carry their state in `steerDelivery`; plain rows carry
     * `terminalDelivery` and read as sending… / sent / failed · tap to retry.
     */
    fun pushTerminalEcho(clientId: String, text: String, steered: Boolean = false, images: List<String> = emptyList(), attachments: List<JsonObject> = emptyList()): ItemState {
        val local = ItemState("local-$clientId", "userMessage", buildJsonObject {
            put("content", terminalEchoContent(text, images, attachments))
            put("clientId", clientId)
            put("terminalInjected", true)
        })
        local.text = text
        local.steered = steered
        local.terminalDelivery = "sending"
        if (steered) local.steerDelivery = "sending"
        pushLocal(local)
        if (terminalEchoes.size >= TERMINAL_ECHO_CAP) terminalEchoes.removeAt(0)
        terminalEchoes += TerminalEcho(local, clientId, text, clock())
        return local
    }

    /** True for a row [pushTerminalEcho] created (whatever id it is keyed by now). */
    fun isTerminalEcho(row: ItemState): Boolean = terminalEchoes.any { it.row === row }

    /**
     * A server user row without a clientId: if it says what a terminal write this client made
     * within the window said ([sameWords] — the typed text, or the helm's echo of it with its
     * attachment lines), it IS that write — merge and return the surviving row; else null. Oldest
     * unmatched echo wins so two identical writes fold in order.
     */
    private fun foldTerminalEcho(item: JsonObject): ItemState? {
        if (terminalEchoes.isEmpty()) return null
        val text = (item.str("text") ?: contentText(item)).trim()
        if (text.isEmpty()) return null
        val now = clock()
        val echo = terminalEchoes.firstOrNull {
            !it.matched && now - it.at <= TERMINAL_ECHO_WINDOW_MS && (sameWords(text, it.text) || sameWords(text, bubbleTextOf(it.row)))
        } ?: return null
        echo.matched = true
        echo.row.merge(item)
        echo.row.terminalDelivery = "delivered"
        if (echo.row.steered && echo.row.steerDelivery == "sending") echo.row.steerDelivery = "accepted"
        return echo.row
    }

    fun pushSys(id: String, kind: String, text: String? = null) {
        if (pos.containsKey(id)) return
        val sys = ItemState(id, SYS_TYPE, null)
        sys.text = text ?: ""
        sys.status = kind
        append(sys)
    }

    /**
     * What the operator typed for `turnId` (the failed turn), else the latest
     * user message — a local echo the engine never stamped has no turn id.
     */
    fun retryText(turnId: String?): String? {
        val row = turnId?.let { id -> items.lastOrNull { it.type == "userMessage" && it.turnId == id } }
            ?: items.lastOrNull { it.type == "userMessage" }
            ?: return null
        return row.text.ifEmpty { contentText(row.raw) }.takeIf { it.isNotBlank() }
    }

    /**
     * The user message a retry replaces: the one `turnId` (the failed turn)
     * carried, else the newest one whose delivery failed. Steers ride inside
     * another message's turn and are never the thing being retried.
     */
    fun failedUserItem(turnId: String?): ItemState? =
        turnId?.let { id -> items.lastOrNull { it.type == "userMessage" && !it.steered && it.turnId == id } }
            ?: items.lastOrNull { it.type == "userMessage" && !it.steered && deliveryStage(it) == DeliveryStage.Failed }

    /**
     * Remove a failed message's bubble and the leftovers of the turn that
     * carried it (agent/tool stubs) so its retry shows as one bubble, not a
     * second copy. A completed answer is never dropped — items sharing a turn
     * share its status, so only a genuinely failed turn loses anything.
     */
    fun dropFailedTurn(item: ItemState) {
        val turnId = item.turnId
        val doomed = items.filterTo(HashSet()) { row ->
            row === item || (turnId != null && row.turnId == turnId && row.turnStatus != "completed")
        }
        if (doomed.isEmpty()) return
        removeRows(doomed)
    }

    /**
     * Delivery stage of a user bubble, derived — nothing is stored. Labels
     * only appear for definite states: a turn that ended without a status
     * (older hydration, engine exit) reads as done rather than failed.
     */
    fun deliveryStage(item: ItemState): DeliveryStage {
        if (item.type != "userMessage" || item.steered) return DeliveryStage.Done
        // A terminal write has no turn of its own: its RPC is the whole story.
        item.terminalDelivery?.let {
            return when (it) {
                "sending" -> DeliveryStage.Sending
                "sent" -> DeliveryStage.Sent
                "failed" -> DeliveryStage.Failed
                else -> DeliveryStage.Done
            }
        }
        when (item.turnStatus) {
            "failed" -> return DeliveryStage.Failed
            null -> {}
            else -> return DeliveryStage.Done
        }
        val turnId = item.turnId
        if (turnId != null) {
            return if (running && activeTurnId == turnId) DeliveryStage.Sent else DeliveryStage.Done
        }
        // No turn has claimed it. A server echo without a turn is history; an
        // optimistic echo is either still on its way or its send never landed.
        if (!item.id.startsWith("local-")) return DeliveryStage.Done
        return if (running) DeliveryStage.Sending else DeliveryStage.Failed
    }

    fun resetTo(threadId: String?, cwd: String?, keepUsage: Boolean = false) {
        items.clear()
        pos.clear()
        this.threadId = threadId
        threadName = null
        routeLabel = null
        this.cwd = cwd
        running = false
        activeTurnId = null
        turnStartedAt = null
        lastActivityAt = null
        liveActivityAt = null
        awaitingTurn = false
        progressAt = null
        stall = null
        undeliveredSteer = null
        stopRequestedAt = null
        abandonedTurns.clear()
        terminalEchoes.clear()
        activeItemId = null
        retrying = null
        notice = null
        if (!keepUsage) usage = null
        engineDown = null
        readOnly = false
        queued.clear()
        terminal = null
        // A reset mid-hydration must not leave the loading state stranded —
        // the late hydrate() is dropped by its threadId check.
        hydrating = false
        tailStart = 0
    }

    /**
     * The parsed, store-independent half of a `thread/resume` payload: fresh
     * rows and thread fields, computed by [prepareHydration] — on any thread,
     * since it touches nothing the screen observes.
     */
    class Hydration internal constructor(
        internal val rows: List<ItemState>,
        internal val threadName: String?,
        internal val routeLabel: String?,
        internal val cwd: String?,
        internal val readOnly: Boolean,
        internal val queued: List<QueuedMessage>,
        internal val terminal: TerminalInfo?,
    )

    /**
     * Pure parse of a `thread/resume` payload (mirrors the web `flatten`):
     * builds detached [ItemState]s — nobody observes them yet, so this may run
     * on Default. A multi-MB laptop transcript parsed on Main was the frozen
     * screen the terminal poller used to cause.
     */
    fun prepareHydration(threadId: String, thread: JsonObject?): Hydration {
        val byId = LinkedHashMap<String, ItemState>()
        fun sys(id: String, kind: String) {
            if (byId.containsKey(id)) return
            byId[id] = ItemState(id, SYS_TYPE, null).also { it.status = kind }
        }
        val turns = thread?.get("turns") as? JsonArray
        turns?.forEach { turnEl ->
            val turn = turnEl as? JsonObject ?: return@forEach
            val turnId = turn.str("id")
            val turnStatus = turn.str("status")
            (turn["items"] as? JsonArray)?.forEach { itemEl ->
                val item = itemEl as? JsonObject ?: return@forEach
                val id = item.str("id") ?: return@forEach
                val row = byId[id]?.also { it.merge(item) }
                    ?: ItemState(id, item.str("type") ?: "unknown", item).also {
                        it.steered = item.bool("steered") == true
                        byId[id] = it
                    }
                if (turnId != null) row.turnId = turnId
                row.turnStatus = turnStatus
            }
            if (turnStatus == "interrupted") sys("sys-$turnId", "interrupted")
        }
        fun queuedOf(rows: JsonArray?): List<QueuedMessage> = rows?.mapNotNull { element ->
            val row = element as? JsonObject ?: return@mapNotNull null
            val id = row.str("id") ?: return@mapNotNull null
            val text = row.str("text") ?: return@mapNotNull null
            QueuedMessage(id, row.str("threadId") ?: threadId, row.str("clientId") ?: id, text, row.long("createdAt") ?: 0L)
        } ?: emptyList()
        return Hydration(
            rows = byId.values.toList(),
            threadName = thread?.str("name"),
            // A helm that names the thread's route but not its label (C6) still gets a readable header.
            routeLabel = thread?.str("routeLabel")
                ?: thread?.str("model")?.takeIf { it.isNotBlank() }?.let { model ->
                    turnRouteLabel(model, thread.str("provider"), null, threadId)
                },
            cwd = thread?.str("cwd"),
            readOnly = thread?.bool("readOnly") == true,
            queued = queuedOf(thread?.get("queued") as? JsonArray),
            terminal = (thread?.get("terminal") as? JsonObject)?.let(::terminalInfoOf),
        )
    }

    /** thread/resume payload → full transcript, all on the caller's thread. */
    fun hydrate(threadId: String, thread: JsonObject?) {
        if (this.threadId != threadId) return // user moved on mid-load
        applyHydration(threadId, prepareHydration(threadId, thread))
    }

    /**
     * [hydrate] with the parse on Default and only the snapshot writes on the
     * caller (Main). Sessions use this; the sync form stays for tests.
     */
    suspend fun hydrateOffMain(threadId: String, thread: JsonObject?) {
        if (this.threadId != threadId) return
        val prepared = withContext(Dispatchers.Default) { prepareHydration(threadId, thread) }
        applyHydration(threadId, prepared)
    }

    /** Install prepared rows, keeping what landed live while resume was in flight. */
    fun applyHydration(threadId: String, prepared: Hydration) {
        if (this.threadId != threadId) return // user moved on mid-load
        val terminalSnapshot = threadId.startsWith("terminal-")
        val live = items.toList()
        // Every key a live row answers to: a swapped echo keeps its `local-*` id but is keyed by the helm's.
        val keysOf = HashMap<ItemState, MutableList<String>>()
        pos.forEach { (key, row) -> keysOf.getOrPut(row) { ArrayList() } += key }
        items.clear()
        pos.clear()
        // Writes the helm folded into one prompt (a terminal merged the pastes) are that prompt now.
        val absorbedIds = HashSet<String>()
        val absorbedClients = HashSet<String>()
        prepared.rows.forEach { row ->
            row.raw?.let { raw -> absorbedIds += raw.strings("absorbedIds"); absorbedClients += raw.strings("absorbedClientIds") }
        }
        fun absorbed(row: ItemState): Boolean = row.type == "userMessage" &&
            (row.id in absorbedIds || keysOf[row].orEmpty().any { it in absorbedIds } ||
                clientIdOf(row)?.let { it in absorbedClients } == true)
        val hydrated = prepared.rows.filterNot(::absorbed)
        hydrated.forEach(::append)
        val byClient = HashMap<String, ItemState>()
        items.forEach { item ->
            val clientId = item.raw?.str("clientId")
            if (item.type == "userMessage" && clientId != null) byClient[clientId] = item
        }
        // A live row matched to a hydrated one keeps answering to its keys there: a late event under them
        // lands on that row instead of opening a second one.
        fun adopt(target: ItemState, row: ItemState) {
            (keysOf[row].orEmpty() + row.id).forEach { key -> if (pos[key] == null) pos[key] = target }
        }
        // Keep events that landed while resume was in flight. Hydration is the
        // stable base; live rows win on overlap and live-only rows append.
        val claimed = HashSet<ItemState>()
        val unmatched = ArrayList<ItemState>()
        live.forEach { row ->
            if (absorbed(row)) {
                terminalEchoes.removeAll { it.row === row }
                return@forEach
            }
            // No history holds this device's own rows: placed back below, never dropped as stale.
            if (isLocalOnly(row)) return@forEach
            val existing = pos[row.id]
                ?: keysOf[row].orEmpty().firstNotNullOfOrNull { pos[it] }
                ?: if (row.type == "userMessage") clientIdOf(row)?.let { byClient[it] } else null
            if (existing != null) {
                if (!terminalSnapshot || row.id.startsWith("local-") || row.raw?.bool("terminalInjected") == true) {
                    existing.mergeLive(row)
                    existing.turnId = row.turnId ?: existing.turnId
                }
                claimed += existing
                adopt(existing, row)
                terminalEchoes.forEach { if (it.row === row) { it.row = existing; it.matched = true } }
            } else {
                unmatched += row
            }
        }
        // A Hermes transcript renames every row: the run streamed `hermes-msg-*`,
        // `hermes-think-*`, `hermes-tool-*`; the gateway's history answers with
        // `hist-*`, so nothing above matched and every finished exchange was
        // appended again after its own transcript. For a finished turn the
        // transcript is the truth: a live row folds into its twin (same kind,
        // same words) and keeps its live extras, or goes. Rows of the turn still
        // running — and the user's message that started it — are newer than any
        // transcript and stay.
        if (threadId.startsWith("hermes-")) {
            val runningTurn = activeTurnId.takeIf { running }
            unmatched.removeAll { row ->
                val current = runningTurn != null && row.turnId == runningTurn
                val pending = row.id.startsWith("local-") && (row.turnId == null || row.turnId == runningTurn)
                if (current || pending) return@removeAll false
                prepared.rows.firstOrNull { it !in claimed && sameExchangeRow(it, row) }?.let { twin ->
                    twin.mergeLive(row)
                    claimed += twin
                }
                true
            }
        }
        // A terminal write whose transcript twin carries neither its id nor its clientId (an older
        // helm, a row it could not place) folds into the newest hydrated user row nobody claimed that
        // says the same ([sameWords]: the typed text, or the helm's echo of it) — newest write first,
        // so a repeated "yes" keeps both, in order. Writes from other devices fold too. No time
        // window: a snapshot holding the twin is the proof; an unpaired echo was appended after the
        // reply (owner 2026-10-24: "my message after the response and then my message before it too").
        val folded = HashSet<ItemState>()
        for (row in unmatched.asReversed()) {
            if (row.type != "userMessage") continue
            val echo = terminalEchoes.firstOrNull { it.row === row }
            if (echo == null && row.raw?.bool("terminalInjected") != true) continue
            val words = listOfNotNull(echo?.text, bubbleTextOf(row)).filter { it.isNotBlank() }
            val twin = hydrated.lastOrNull { candidate ->
                candidate.type == "userMessage" && candidate !in claimed && words.any { sameWords(bubbleTextOf(candidate), it) }
            } ?: continue
            twin.mergeLive(row)
            if (echo != null) {
                twin.terminalDelivery = "delivered"
                if (twin.steered && twin.steerDelivery == "sending") twin.steerDelivery = "accepted"
                echo.row = twin
                echo.matched = true
            }
            claimed += twin
            folded += row
            adopt(twin, row)
        }
        unmatched.forEach { row ->
            if (row in folded) return@forEach
            val echo = terminalEchoes.firstOrNull { it.row === row }
            if (!terminalSnapshot || echo != null || row.id.startsWith("local-") || row.raw?.bool("terminalInjected") == true) {
                append(row)
                keysOf[row].orEmpty().forEach { key -> if (pos[key] == null) pos[key] = row }
            }
        }
        restoreLocalRows(live, keysOf)
        threadName = prepared.threadName
        routeLabel = prepared.routeLabel
        cwd = prepared.cwd ?: cwd
        readOnly = prepared.readOnly
        queued.clear()
        queued.addAll(prepared.queued)
        terminal = prepared.terminal
        hydrating = false
        tailStart = items.size
    }

    /** Rows only this device has: `/img` `/tts` `/video` results and `!` shell output. */
    private fun isLocalOnly(row: ItemState): Boolean = row.type == "tiller/gen" || row.type == "tiller/term"

    /**
     * A re-read put this device's own rows back where they were: each in the exchange it followed —
     * after as many user messages as preceded it on screen, before the next — in their order. A Hermes
     * re-read used to drop them all (every row outside the running turn was treated as stale).
     */
    private fun restoreLocalRows(live: List<ItemState>, keysOf: Map<ItemState, List<String>>) {
        var users = 0
        val placed = ArrayList<Pair<ItemState, Int>>()
        for (row in live) {
            if (row.type == "userMessage") users += 1
            else if (isLocalOnly(row) && pos[row.id] == null) placed += row to users
        }
        placed.forEach { (row, before) ->
            var seen = 0
            val at = items.indexOfFirst { it.type == "userMessage" && seen++ == before }
            if (at < 0) items.add(row) else items.add(at, row)
            pos[row.id] = row
            keysOf[row].orEmpty().forEach { key -> if (pos[key] == null) pos[key] = row }
        }
    }

    /** Fresh watching/queue truth from `thread/status` — heals missed SSE. */
    fun reconcileRun(thread: JsonObject) {
        val live = thread.bool("running") ?: return // older servers cannot establish liveness
        // A run this client only now learns about: its silence is measured from here, not from
        // whatever turn last moved on this thread.
        if (live && (!running || progressAt == null)) progressAt = clock()
        running = live
        awaitingTurn = false
        activeTurnId = if (live) thread.str("activeTurnId") else null
        if (!live) { activeItemId = null; turnStartedAt = null; stall = null; stopRequestedAt = null }
    }

    /**
     * The stream just came (back) up: anything missed while it was down has been replayed or will
     * be re-read, so silence before this moment is not evidence the model stalled.
     */
    fun markObserved() {
        if (running) progressAt = clock()
    }

    /**
     * End the running turn on this client only: "Mark stopped" after a stop the engine never
     * confirmed, or a retry abandoning a stuck turn. A late `turn/completed` for it still lands.
     */
    fun settleLocally(status: String = "interrupted") {
        val turnId = activeTurnId
        if (turnId != null) {
            items.filter { it.turnId == turnId && it.turnStatus == null }.forEach { it.turnStatus = status }
            abandonedTurns += turnId
        }
        if (status == "interrupted") pushSys("sys-${turnId ?: "turn"}", "interrupted")
        running = false
        activeTurnId = null
        activeItemId = null
        turnStartedAt = null
        retrying = null
        awaitingTurn = false
        stall = null
        stopRequestedAt = null
    }

    /**
     * The corrections of the last strand (steers after its user message) whose words the
     * undelivered text names — the gateway may hand several queued ones back joined — read
     * "not delivered" from now on. Nothing is marked on a guess.
     */
    private fun markSteerUndelivered(text: String) {
        val wanted = echoCore(text)
        if (wanted.isEmpty()) return
        val strand = items.indexOfLast { it.type == "userMessage" && !it.steered }
        for (index in (strand + 1).coerceAtLeast(0) until items.size) {
            val row = items[index]
            if (row.type != "userMessage" || !row.steered || row.steerDelivery == "failed") continue
            val words = echoCore(bubbleTextOf(row))
            if (words.isNotEmpty() && (words == wanted || wanted.contains(words))) row.steerDelivery = "undelivered"
        }
    }

    fun applyStatus(status: JsonObject) {
        readOnly = status.bool("readOnly") == true
        queued.clear()
        (status["queued"] as? JsonArray)?.forEach { element ->
            val row = element as? JsonObject ?: return@forEach
            val id = row.str("id") ?: return@forEach
            val owner = row.str("threadId") ?: threadId ?: return@forEach
            val clientId = row.str("clientId") ?: id
            val text = row.str("text") ?: return@forEach
            queued.add(QueuedMessage(id, owner, clientId, text, row.long("createdAt") ?: 0L))
        }
        terminal = (status["terminal"] as? JsonObject)?.let(::terminalInfoOf)
    }

    // ------------------------------------------------------------- events

    /** Thread-scoped methods must match the open thread; the rest pass. */
    private fun relevant(method: String, p: JsonObject): Boolean {
        if (method.startsWith("tiller/") || method.startsWith("account/")) return true
        val eventThread = p.str("threadId") ?: (p["thread"] as? JsonObject)?.str("id")
        // Untagged engine/global events still pass. A tagged event must match
        // even when this store is blank: null means "no thread selected", not
        // "accept events from every session".
        return eventThread == null || eventThread == threadId
    }

    /** Applies one event. Approval events are handled a level up. */
    fun apply(event: HelmEvent) {
        val p = event.params
        if (!relevant(event.method, p)) return
        if (event.method.startsWith("item/") || event.method.startsWith("turn/")) {
            lastActivityAt = nowMs()
            // Any turn event is progress: the quiet clock restarts and a stall report is history.
            progressAt = clock()
            stall = null
            awaitingTurn = false
        }
        // A terminal-owned thread has no turn events of its own; the helm's transcript
        // watch pushes item/started|completed — that is "the transcript is updating".
        if (readOnly && event.method.startsWith("item/")) liveActivityAt = clock()

        when (event.method) {
            "thread/started" -> {
                val thread = p["thread"] as? JsonObject ?: return
                // Adopt only when nothing is open — a foreign thread must not hijack.
                if (threadId != null && thread.str("id") != threadId) return
                threadId = thread.str("id") ?: threadId
                cwd = thread.str("cwd") ?: cwd
                threadName = thread.str("name") ?: threadName
                routeLabel = thread.str("routeLabel") ?: routeLabel
                engineDown = null
            }

            "thread/name/updated" -> threadName = p.str("name") ?: threadName

            "turn/started" -> {
                running = true
                activeTurnId = (p["turn"] as? JsonObject)?.str("id")
                // The optimistic echo is the only user row an engine that never
                // echoes (hermes) will ever show — stamp it with the turn so a
                // failed turn/completed reaches its bubble. Only this client's
                // own echoes qualify; a foreign turn must not claim old rows.
                activeTurnId?.let { turnId ->
                    items.lastOrNull {
                        it.type == "userMessage" && !it.steered && it.turnId == null && it.id.startsWith("local-")
                    }?.turnId = turnId
                }
                if (turnStartedAt == null) turnStartedAt = nowMs()
                retrying = null
                notice = null
                engineDown = null
            }

            "turn/completed" -> {
                val turn = p["turn"] as? JsonObject
                val turnId = turn?.str("id")
                // A turn this client already abandoned (Retry on a stuck turn) can still finish
                // on the helm; its completion must not end the run that replaced it.
                val current = turnId !in abandonedTurns &&
                    (turnId == null || activeTurnId == null || turnId == activeTurnId)
                val elapsedMs = if (current) turnElapsedMs(turn?.long("elapsedMs"), turnStartedAt) else turn?.long("elapsedMs")
                items.filter { it.turnId != null && it.turnId == turnId }.forEach {
                    it.turnStatus = turn?.str("status")
                }
                if (current) {
                    running = false
                    activeTurnId = null
                    turnStartedAt = null
                    activeItemId = null
                    retrying = null
                    stopRequestedAt = null
                }
                // Provenance footer onto the turn's final reply — the route as a person reads
                // it (C6), never the raw routing id.
                val model = turn?.str("model")
                val reply = items.lastOrNull { turnId != null && it.turnId == turnId && it.type == "agentMessage" }
                elapsedMs?.let { reply?.elapsedMs = it }
                if (model != null) {
                    reply?.footer = turnRouteLabel(model, turn.str("provider"), turn.str("executedModel"), threadId)
                }
                if (!current) return
                when (turn?.str("status")) {
                    "interrupted" -> pushSys("sys-${turn.str("id") ?: "turn"}", "interrupted")
                    "failed" -> {
                        val message = (turn["error"] as? JsonObject)?.str("message") ?: "Run failed without an error detail"
                        notice = noticeFrom(message, (turn["error"] as? JsonObject)?.get("codexErrorInfo"))
                    }
                    else -> {}
                }
            }

            "item/started" -> {
                val item = p["item"] as? JsonObject ?: return
                upsert(item, p.str("turnId"))
                activeItemId = item.str("id") ?: activeItemId
                retrying = null
            }

            // A row first seen at its completion still belongs to its turn: Retry drops it with
            // the failed turn and "fork from here" can cut on it.
            "item/updated" -> (p["item"] as? JsonObject)?.let { upsert(it, p.str("turnId")) }

            "item/completed" -> {
                val item = p["item"] as? JsonObject ?: return
                upsert(item, p.str("turnId"))
                if (activeItemId == item.str("id")) activeItemId = null
                retrying = null
            }

            "item/agentMessage/delta", "item/plan/delta" -> {
                val id = p.str("itemId") ?: return
                val type = if (event.method.startsWith("item/plan")) "plan" else "agentMessage"
                val item = pos[id] ?: ItemState(id, type, null).also(::append)
                item.text += p.str("delta") ?: ""
                activeItemId = id
                retrying = null
            }

            "item/reasoning/textDelta", "item/reasoning/summaryTextDelta" -> {
                val id = p.str("itemId") ?: return
                val key = if (event.method.endsWith("summaryTextDelta")) "summary" else "content"
                val item = pos[id] ?: ItemState(id, "reasoning", null).also(::append)
                item.appendPart(key, p.long("contentIndex")?.toInt() ?: 0, p.str("delta") ?: "")
                activeItemId = id
                retrying = null
            }

            "item/commandExecution/outputDelta" -> {
                val id = p.str("itemId") ?: return
                pos[id]?.let {
                    it.output += p.str("delta") ?: ""
                    p.long("activityAt")?.let { at -> it.updatedAtMs = at }
                }
                activeItemId = id
                retrying = null
            }

            "thread/tokenUsage/updated" -> {
                val tokenUsage = p["tokenUsage"] as? JsonObject
                val total = tokenUsage?.get("total") as? JsonObject ?: return
                usage = Usage(
                    totalTokens = total.long("totalTokens"),
                    inputTokens = total.long("inputTokens"),
                    cachedInputTokens = total.long("cachedInputTokens"),
                    outputTokens = total.long("outputTokens"),
                    contextWindow = tokenUsage.long("modelContextWindow"),
                )
            }

            "error" -> {
                val message = (p["error"] as? JsonObject)?.str("message")
                if (p.bool("willRetry") == true) {
                    retrying = message ?: "Stream dropped — retrying"
                } else {
                    running = false
                    activeItemId = null
                    turnStartedAt = null
                    retrying = null
                    awaitingTurn = false
                    stall = null
                    stopRequestedAt = null
                    notice = noticeFrom(
                        message ?: "The engine reported an error.",
                        (p["error"] as? JsonObject)?.get("codexErrorInfo"),
                    )
                }
            }

            // A watched claude session's terminal let go (or grabbed it back).
            "tiller/claudeLive" -> {
                if (p.str("threadId") == threadId) {
                    readOnly = p.bool("live") == true
                    terminal = if (readOnly) {
                        (p["terminal"] as? JsonObject)?.let(::terminalInfoOf) ?: terminal
                    } else null
                }
            }

            // The failed turn's upstream is dry or refusing; these proxy models
            // answered a live ping seconds ago, in preference order. Attach them
            // to the failure notice so the card can offer a same-thread retry.
            "tiller/alternatives" -> {
                if (p.str("threadId") != threadId) return
                val alts = (p["alternatives"] as? JsonArray).orEmpty().mapNotNull { element ->
                    val row = element as? JsonObject ?: return@mapNotNull null
                    val model = row.str("model")?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    ModelAlternative(model, row.str("label")?.takeIf { it.isNotBlank() } ?: model,
                        row.long("ms"))
                }
                val turnId = p.str("turnId")
                val current = notice
                val upstreamFailure = current != null && current.kind in setOf(
                    NoticeKind.Error, NoticeKind.Auth, NoticeKind.RateLimit, NoticeKind.Overloaded,
                )
                notice = if (upstreamFailure) {
                    current!!.copy(alternatives = alts, retryTurnId = turnId)
                } else {
                    val message = p.str("message")
                        ?: p.str("failedModel")?.let { "$it is not answering." }
                        ?: "The model is not answering."
                    noticeFrom(message, null).copy(alternatives = alts, retryTurnId = turnId)
                }
            }

            "tiller/claudeQueue" -> {
                if (p.str("threadId") != threadId) return
                val owner = threadId ?: return
                queued.clear()
                (p["queued"] as? JsonArray)?.forEach { element ->
                    val row = element as? JsonObject ?: return@forEach
                    val id = row.str("id") ?: return@forEach
                    val text = row.str("text") ?: return@forEach
                    queued.add(
                        QueuedMessage(
                            id = id,
                            threadId = row.str("threadId") ?: owner,
                            clientId = row.str("clientId") ?: id,
                            text = text,
                            createdAt = row.long("createdAt") ?: 0L,
                        ),
                    )
                }
            }

            // Streamed output of a threadless `!` shell command (command/exec).
            "command/exec/outputDelta" -> {
                val id = "term-${p.str("processId")}"
                val item = byId(id) ?: return
                val decoded = runCatching {
                    @OptIn(kotlin.io.encoding.ExperimentalEncodingApi::class)
                    kotlin.io.encoding.Base64.decode(p.str("deltaBase64") ?: "")
                }.getOrNull() ?: return
                item.output += decoded.decodeToString()
            }

            // The codex app-server died. Only the threads it was serving lost their run (C5):
            // a hermes or claude turn on screen is untouched.
            "tiller/codex/exited" -> {
                if (!codexExitAffects(threadId, p)) return
                running = false
                activeItemId = null
                activeTurnId = null
                turnStartedAt = null
                retrying = null
                awaitingTurn = false
                stall = null
                stopRequestedAt = null
                engineDown = EngineDown(p.long("code")?.toInt())
            }

            // The run ended with the owner's mid-turn correction still queued (Hermes'
            // `pending_steer`): the model never read it. Its bubble stops claiming it was taken,
            // and the words wait to be sent as a new message (the web's "That follow-up was not
            // delivered." line).
            "tiller/steerUndelivered" -> {
                if (p.str("threadId") != threadId) return
                val text = p.str("text")?.takeIf { it.isNotBlank() } ?: return
                undeliveredSteer = text
                markSteerUndelivered(text)
            }

            // C4: the helm saw no event on this turn for `silentForMs`; `alive` while its gateway
            // still reports the run (then it never stops it — only the owner's Stop does; it fails
            // the turn only once the gateway stops reporting the run at all). Shown until the next
            // turn event; a stale report for another turn is not.
            "tiller/turnStalled" -> {
                if (!running || p.str("threadId") != threadId) return
                val turnId = p.str("turnId")
                if (turnId != null && activeTurnId != null && turnId != activeTurnId) return
                stall = TurnStall(turnId, p.long("silentForMs")?.coerceAtLeast(0) ?: 0L, clock(), alive = p.bool("alive") == true)
            }
        }
    }
}

const val SYS_TYPE = "tiller/sys"

/** A transcript row repeating a terminal write's text this long after it is that write. */
internal const val TERMINAL_ECHO_WINDOW_MS = 30_000L
/** How many terminal writes per thread are remembered for folding. */
internal const val TERMINAL_ECHO_CAP = 64

/**
 * Whether `tiller/codex/exited` ends the open thread's run. A helm that names the threads it was
 * serving (`threadIds`, C5) is taken at its word; an older one names none, and then only a codex
 * thread — not a hermes, claude or laptop-terminal one — can have lost its engine.
 */
internal fun codexExitAffects(openThreadId: String?, params: JsonObject): Boolean {
    val open = openThreadId ?: return false
    val named = (params["threadIds"] as? JsonArray)?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
    if (named != null) return open in named
    return listOf("hermes-", "claude-", "terminal-").none { open.startsWith(it) }
}

/**
 * A route as a person reads it — the reply footer and the fallback header (C6). The wire's
 * `model` is a routing id (`tiller-proxy::oai/gpt-5.6-sol`, `claude-fable-5-1[1m]`), plumbing
 * rather than a name. Mirrors the helm's own `hermesRouteLabel`/`claudeRouteLabel`, so the footer
 * names the route the header does. When the gateway reports it executed a different model
 * (`executedModel`), that is said too.
 */
internal fun turnRouteLabel(model: String, provider: String?, executedModel: String?, threadId: String?): String {
    val route = model.trim()
    val engine = when {
        threadId?.startsWith("claude-") == true || provider == "claude" -> "claude"
        threadId?.startsWith("hermes-") == true || provider == "hermes" -> "hermes"
        else -> "codex"
    }
    val bare = route.removePrefix("tiller-proxy::")
    val leaf = bare.substringAfterLast('/').ifBlank { bare }
    val label = when (engine) {
        "hermes" -> {
            val name = leaf.replace(Regex("(?i)glm[- ]?5\\.3"), "GLM-5.3")
            if (name.startsWith("hermes", ignoreCase = true)) name else "Hermes · $name"
        }
        "claude" -> {
            val trimmed = leaf.replace(Regex("\\[\\w+]$"), "").replace(Regex("-\\d{8}$"), "")
            val family = Regex("(?i)(?:claude[-_ ])?(opus|sonnet|haiku|fable|mythos)[-_ ]?(\\d+(?:[.-]\\d+)?)").find(trimmed)
            if (family != null) {
                "Claude · " + family.groupValues[1].lowercase().replaceFirstChar(Char::uppercase) + " " +
                    family.groupValues[2].replace('-', '.')
            } else if (route == "claude-code" || trimmed.isBlank()) "Claude" else "Claude · $trimmed"
        }
        // Codex routes are already model names; a proxy pool is the useful half of the provenance.
        else -> if (provider != null && provider != "openai") "$bare · $provider" else bare
    }
    val ran = executedModel?.trim()?.takeIf { it.isNotEmpty() } ?: return label
    val ranLeaf = ran.removePrefix("tiller-proxy::").substringAfterLast('/')
    // The gateway reports the bare model it ran; only a different one is news.
    return if (ran == route || ran == bare || ranLeaf.equals(leaf, ignoreCase = true)) label else "$label · ran $ranLeaf"
}

/** What a user bubble shows: streamed `text`, else the `content` parts. */
internal fun bubbleTextOf(item: ItemState): String = item.text.ifEmpty { contentText(item.raw) }.trim()

// The path is absolute, or gone: the terminal drops it and a merged paste may follow the colon directly.
private val ATTACHED_IMAGE_LINE = Regex("""Attached image(?: "[^"\n]*")?:[ \t]*(?:\[Image #\d+\]|/\S*)?""")
private val IMAGE_CHIP = Regex("""\[Image #\d+\]""")
private val BLANK_RUN = Regex("""\s+""")

/**
 * The words of a user message as a terminal keeps them: the helm's "Attached image …: /path" lines
 * (Claude Code turns the path into an "[Image #N]" chip) and the chips removed, whitespace runs
 * collapsed. The helm (`sessions.ts` `echoCore`) and the web store fold echoes by the same rule.
 */
internal fun echoCore(text: String): String =
    text.replace(ATTACHED_IMAGE_LINE, " ").replace(IMAGE_CHIP, " ").replace(BLANK_RUN, " ").trim()

private val ATTACHED_IMAGE_PATH = Regex("""(Attached image(?: "[^"\n]*")?:)[ \t]*/\S*""")
private val HAS_ATTACHED_PATH = Regex("""Attached image(?: "[^"\n]*")?:[ \t]*/""")

/**
 * Two attachment-only writes (no words left): the same "Attached image …:" labels — a laptop's
 * own image paste has none — and, when both still carry their paths, the same paths.
 */
internal fun sameAttachments(a: String, b: String): Boolean {
    fun labels(text: String) = text.replace(IMAGE_CHIP, " ").replace(ATTACHED_IMAGE_PATH, "\$1").replace(BLANK_RUN, " ").trim()
    val left = labels(a)
    if (left.isEmpty() || left != labels(b)) return false
    return if (HAS_ATTACHED_PATH.containsMatchIn(a) && HAS_ATTACHED_PATH.containsMatchIn(b)) {
        a.replace(BLANK_RUN, " ").trim() == b.replace(BLANK_RUN, " ").trim()
    } else true
}

/**
 * Whether two user texts are the same message for folding an echo: the same [echoCore], or — when
 * neither has words left (an attachment-only write) — [sameAttachments].
 */
internal fun sameWords(a: String, b: String): Boolean {
    val coreA = echoCore(a)
    val coreB = echoCore(b)
    return if (coreA.isNotEmpty() || coreB.isNotEmpty()) coreA == coreB else sameAttachments(a, b)
}

/** The client id a user row answers to: the helm's `clientId`, or its optimistic `local-<clientId>` id. */
internal fun clientIdOf(row: ItemState): String? =
    row.raw?.str("clientId") ?: row.id.takeIf { it.startsWith("local-") }?.removePrefix("local-")

/** A JSON array of strings, or empty. */
internal fun JsonObject.strings(key: String): List<String> =
    (this[key] as? JsonArray).orEmpty().mapNotNull { element ->
        (element as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() }
    }

/** The thinking a reasoning row shows: the streamed text when there is one. Older helms closed a
 *  streamed row with the reply relayed as its `summary`; showing both doubled the row. */
internal fun reasoningTextOf(item: ItemState): String {
    val streamed = item.content.joinToString("\n\n").trim()
    return streamed.ifEmpty { item.summary.joinToString("\n\n").trim() }
}

/** "Thinking" while the step runs, "Thought for 6 s" once it closed with its timings, and plain
 *  "Thought" for a reopened row, whose timings the transcript does not keep. */
internal fun reasoningLabel(item: ItemState, live: Boolean): String {
    if (live) return "Thinking"
    val started = item.raw?.long("startedAtMs")
    val ended = item.completedAtMs
    if (started == null || ended == null || ended < started) return "Thought"
    return "Thought for ${formatWorkedTime(maxOf(1_000L, ended - started))}"
}

/** Live row and transcript row describe the same thing (Hermes renames ids between the two). */
internal fun sameExchangeRow(hydrated: ItemState, live: ItemState): Boolean {
    if (hydrated.type != live.type) return false
    return when (live.type) {
        "userMessage" -> bubbleTextOf(hydrated) == bubbleTextOf(live)
        "agentMessage" -> hydrated.text.trim() == live.text.trim()
        "reasoning" -> reasoningTextOf(hydrated) == reasoningTextOf(live)
        else -> hydrated.raw?.str("tool") == live.raw?.str("tool") &&
            hydrated.raw?.get("arguments")?.toString() == live.raw?.get("arguments")?.toString()
    }
}

/** `terminal` object of thread/resume, thread/status and tiller/claudeLive. */
internal fun terminalInfoOf(value: JsonObject): TerminalInfo = TerminalInfo(
    available = value.bool("available") == true,
    kind = value.str("kind"),
    label = value.str("label"),
    takeover = (value["takeover"] as? JsonObject)?.let { lease ->
        val pid = lease.long("pid")
        val procStart = lease.long("procStart")
        if (pid != null && procStart != null) TakeoverLease(pid, procStart) else null
    },
)

internal expect fun nowMs(): Long

/**
 * The optimistic terminal echo's `content`: the text, then one `localImage` part per attached upload
 * so the row shows thumbnails at once — the same shape the helm echoes back (sessions.ts
 * `terminalEchoItem`), so the two rows fold into one.
 */
internal fun terminalEchoContent(text: String, images: List<String>, attachments: List<JsonObject> = emptyList()): JsonArray = buildJsonArray {
    add(buildJsonObject { put("type", "text"); put("text", text) })
    images.forEach { path -> add(buildJsonObject { put("type", "localImage"); put("path", path) }) }
    attachments.forEach { add(it) }
}
