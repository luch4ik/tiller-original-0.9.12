package online.luchik.helm.state

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * The slice of the app-server protocol Tiller renders, plus the app-level
 * vocabulary built on it — a port of web `lib/protocol.ts`. Loose JSON stays
 * loose: an unknown item variant degrades to a labelled row, never a crash.
 */

// -------------------------------------------------------------- json sugar

fun JsonObject.str(key: String): String? =
    (this[key] as? JsonPrimitive)?.contentOrNullSafe()

private fun JsonPrimitive.contentOrNullSafe(): String? =
    if (this is kotlinx.serialization.json.JsonNull) null
    else runCatching { content }.getOrNull()

fun JsonObject.long(key: String): Long? = (this[key] as? JsonPrimitive)?.longOrNull

/** Older Hermes gateways serialize Unix seconds as fractional numbers.
 * Keep this tolerance limited to timestamps, never identifiers or counters. */
fun JsonObject.unixSeconds(key: String): Long? {
    val value = (this[key] as? JsonPrimitive)?.doubleOrNull ?: return null
    return value.takeIf { it.isFinite() && it >= 0 && it < Long.MAX_VALUE.toDouble() }?.toLong()
}

fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull

/** Concatenated `text` parts of a message `content` array — user echoes carry it, not `text`. */
fun contentText(raw: JsonObject?): String {
    val content = raw?.get("content") as? JsonArray ?: return ""
    return content.joinToString("") { part ->
        val obj = part as? JsonObject ?: return@joinToString ""
        if (obj.str("type") == "text") obj.str("text") ?: "" else ""
    }
}

/** Codex sends some enums as tagged objects, e.g. `{type:"update"}`. */
fun labelOf(value: Any?): String? = when (value) {
    null -> null
    is JsonPrimitive -> value.contentOrNullSafe()
    is JsonObject -> value.str("type")
    is String -> value
    else -> null
}

// -------------------------------------------------------------- approvals

data class Approval(val id: Long, val method: String, val params: JsonObject)

/**
 * The agent asking the human a question mid-run: Hermes' clarify tool, Claude's AskUserQuestion
 * (Tiller's own threads and live laptop terminals alike), Codex requestUserInput.
 */
data class Clarify(
    val id: Long,
    val threadId: String?,
    val question: String,
    val choices: List<String>,
    val multiSelect: Boolean,
    /** The question's short label (AskUserQuestion `header`), when the helm sends one. */
    val header: String? = null,
    /** What a choice means, by label — only the choices that carry a description. */
    val details: Map<String, String> = emptyMap(),
)

/**
 * A wire `tiller/clarifyRequested` or `/api/clarifies` row; null without an id. `header` and
 * `options: [{label, description}]` are optional (helms since 2026-10-24); `choices` stays the labels.
 */
fun parseClarify(params: JsonObject): Clarify? {
    val id = params.long("id") ?: return null
    val choices = (params["choices"] as? JsonArray)
        ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content?.takeIf { c -> c.isNotBlank() } }
        ?: emptyList()
    val details = (params["options"] as? JsonArray)
        ?.mapNotNull { it as? JsonObject }
        ?.mapNotNull { option ->
            val label = option.str("label") ?: return@mapNotNull null
            val description = option.str("description")?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            if (label in choices) label to description else null
        }
        ?.toMap()
        ?: emptyMap()
    return Clarify(
        id = id,
        threadId = params.str("threadId"),
        question = params.str("question") ?: "",
        choices = choices,
        multiSelect = params.bool("multiSelect") == true,
        header = params.str("header")?.trim()?.takeIf { it.isNotEmpty() },
        details = details,
    )
}

/** Laptop prompts reach a VPS helm under ids at or below this (server laptopBridge.ts). */
const val LAPTOP_PROMPT_OFFSET = 1_000_000_000_000L

fun isLaptopPrompt(id: Long): Boolean = id <= -LAPTOP_PROMPT_OFFSET

enum class Verdict { Once, Session, Deny }

/**
 * Codex speaks two decision vocabularies depending on the request family:
 * v2 `item/….../requestApproval` wants accept/decline, the legacy pair wants
 * approved/denied. The server passes our string through verbatim.
 */
fun decisionFor(method: String, verdict: Verdict): String {
    val v2 = method.startsWith("item/") || method.startsWith("mcpServer/")
    return when (verdict) {
        Verdict.Once -> if (v2) "accept" else "approved"
        Verdict.Session -> if (v2) "acceptForSession" else "approvedForSession"
        Verdict.Deny -> if (v2) "decline" else "denied"
    }
}

// ------------------------------------------------------------------ modes

data class Mode(
    val id: String,
    val label: String,
    val glyph: String,
    val blurb: String,
    val approvalPolicy: String,
    /** `SandboxMode` for thread/start. */
    val sandbox: String,
    /** `SandboxPolicy` for per-turn overrides. */
    val sandboxPolicy: JsonObject,
    val danger: Boolean = false,
)

private fun workspaceWrite(): JsonObject = buildJsonObject {
    put("type", "workspaceWrite")
    putJsonArray("writableRoots") {}
    put("networkAccess", true)
    put("excludeTmpdirEnvVar", false)
    put("excludeSlashTmp", false)
}

val MODES: List<Mode> = listOf(
    Mode(
        id = "read", label = "Read", glyph = "◇",
        blurb = "Look, don’t touch. Every write or command needs a yes.",
        approvalPolicy = "on-request", sandbox = "read-only",
        sandboxPolicy = buildJsonObject {
            put("type", "readOnly")
            put("networkAccess", false)
        },
    ),
    Mode(
        id = "ask", label = "Ask", glyph = "?",
        blurb = "Asks before anything it can’t prove is harmless.",
        approvalPolicy = "untrusted", sandbox = "workspace-write",
        sandboxPolicy = workspaceWrite(),
    ),
    Mode(
        id = "auto", label = "Auto", glyph = "»",
        blurb = "Works freely inside the workspace, asks to leave it.",
        approvalPolicy = "on-request", sandbox = "workspace-write",
        sandboxPolicy = workspaceWrite(),
    ),
    Mode(
        id = "full", label = "Full", glyph = "!",
        blurb = "No sandbox, no questions. The machine is its own.",
        approvalPolicy = "never", sandbox = "danger-full-access",
        sandboxPolicy = buildJsonObject { put("type", "dangerFullAccess") },
        danger = true,
    ),
)

const val DEFAULT_MODE = "auto"

fun modeById(id: String?): Mode = MODES.firstOrNull { it.id == id } ?: MODES[2]

val EFFORTS = listOf(
    "low" to "fast, shallow",
    "medium" to "the daily setting",
    "high" to "thinks harder",
    "xhigh" to "some upstreams reject it",
)

// ------------------------------------------------------------------ misc

data class Usage(
    val totalTokens: Long? = null,
    val inputTokens: Long? = null,
    val cachedInputTokens: Long? = null,
    val outputTokens: Long? = null,
    val contextWindow: Long? = null,
)

enum class ConnState { Connecting, Online, Reconnecting, AuthRequired }

enum class NoticeKind { Error, Connection, Loading, Attachment, Action, Context, RateLimit, Auth, Overloaded, NotSteerable }

/** A proxy model that answered a live ping seconds ago — a same-thread retry the failed turn can take. */
data class ModelAlternative(val model: String, val label: String, val ms: Long? = null)

/**
 * A fatal, turn-ending problem — rendered as a notice card with tailored copy.
 * `alternatives` (from `tiller/alternatives`) are models answering right now;
 * `retryTurnId` names the turn whose text a retry replays.
 */
data class Notice(
    val kind: NoticeKind,
    val message: String,
    val alternatives: List<ModelAlternative> = emptyList(),
    val retryTurnId: String? = null,
)

/** Transport failures codex tags with the upstream HTTP status (`{httpConnectionFailed: {httpStatusCode}}`). */
private val HTTP_FAILURES = setOf(
    "httpConnectionFailed",
    "responseStreamConnectionFailed",
    "responseStreamDisconnected",
    "responseTooManyFailedAttempts",
)

private fun noticeKindForStatus(status: Long?): NoticeKind = when (status) {
    401L, 403L -> NoticeKind.Auth
    429L -> NoticeKind.RateLimit
    502L, 503L, 504L, 529L -> NoticeKind.Overloaded
    else -> NoticeKind.Error
}

/**
 * `codexErrorInfo` → the notice it deserves. It arrives as a JSON element: a
 * string tag is a [JsonPrimitive], not a Kotlin [String] — matching only
 * `String` sent every tagged failure to the generic card.
 */
fun noticeFrom(message: String, info: Any?): Notice {
    val tag = when (info) {
        is String -> info
        is JsonObject -> info.keys.firstOrNull() ?: ""
        is JsonPrimitive -> info.contentOrNullSafe() ?: ""
        else -> ""
    }
    if (tag in HTTP_FAILURES && info is JsonObject) {
        return Notice(noticeKindForStatus((info[tag] as? JsonObject)?.long("httpStatusCode")), message)
    }
    return when (tag) {
        "contextWindowExceeded" -> Notice(NoticeKind.Context, message)
        "usageLimitExceeded", "sessionBudgetExceeded", "rateLimitExceeded" -> Notice(NoticeKind.RateLimit, message)
        "unauthorized" -> Notice(NoticeKind.Auth, message)
        "serverOverloaded", "flexUnavailable" -> Notice(NoticeKind.Overloaded, message)
        "activeTurnNotSteerable" -> Notice(NoticeKind.NotSteerable, message)
        else -> Notice(NoticeKind.Error, message)
    }
}

/**
 * Questions an async codex message leaves for the owner (`agentMessage.questions`,
 * codex 0.163) as a markdown list; they are answered with an ordinary message.
 */
fun asyncQuestionsMarkdown(raw: JsonObject?): String {
    val questions = raw?.get("questions") as? JsonArray ?: return ""
    return questions.mapNotNull { element ->
        val question = element as? JsonObject ?: return@mapNotNull null
        val title = question.str("title")?.trim().orEmpty()
        if (title.isEmpty()) return@mapNotNull null
        val options = (question["options"] as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNullSafe()?.trim()?.takeIf(String::isNotEmpty) }
            .orEmpty()
        "- $title" + if (options.isEmpty()) "" else " — " + options.joinToString(" · ")
    }.joinToString("\n")
}

data class NoticeCopy(val title: String, val hint: String? = null)

fun noticeCopy(kind: NoticeKind): NoticeCopy = when (kind) {
    NoticeKind.Context -> NoticeCopy("Context window is full", "Start a new thread to keep going.")
    NoticeKind.RateLimit -> NoticeCopy("Usage limit reached", "The provider is throttling this account.")
    NoticeKind.Auth -> NoticeCopy("Model provider refused auth", "No native login here — pick a proxy model.")
    NoticeKind.Overloaded -> NoticeCopy("Provider overloaded", "Upstream is shedding load — try again shortly.")
    NoticeKind.NotSteerable -> NoticeCopy("Couldn’t steer that turn")
    NoticeKind.Error -> NoticeCopy("Turn failed")
    NoticeKind.Connection -> NoticeCopy("Connection interrupted")
    NoticeKind.Loading -> NoticeCopy("Couldn’t load this thread")
    NoticeKind.Attachment -> NoticeCopy("Attachment needs attention")
    NoticeKind.Action -> NoticeCopy("Couldn’t finish that action")
}

// -------------------------------------------------------------- catalogue

data class ThreadSummary(
    val id: String,
    val title: String,
    val updatedAt: Long,
    val cwd: String?,
    val tillerOwned: Boolean = false,
    /** A run the Hermes scheduler started (`cron_*`): the drawer groups these. */
    val scheduled: Boolean = false,
)

/** Drawer rows, and where older Hermes conversations continue (null: nothing older, or an older helm). */
data class ThreadListing(val rows: List<ThreadSummary>, val hermesCursor: String?)

/** Scheduled Hermes runs, by the helm's flag or (older helms) the gateway's session id. Mirrors web `isScheduledThread`. */
fun ThreadSummary.isScheduledRun(): Boolean = scheduled || id.startsWith("hermes-cron_")

/** Older Hermes pages after a fresh first page: first-page rows win, the rest keep their order. Mirrors web `mergeThreadPages`. */
fun mergeThreadPages(first: List<ThreadSummary>, older: List<ThreadSummary>): List<ThreadSummary> {
    val seen = first.mapTo(HashSet<String>()) { it.id }
    val rest = older.filter { seen.add(it.id) }
    return if (rest.isEmpty()) first else first + rest
}

/**
 * What stays paged in when the first page is read again: every Hermes row shown before that the
 * fresh page no longer carries (a newer chat pushes the last one off the first page, into a gap no
 * cursor reads again), then the older pages, minus what the fresh page shows. Mirrors web `olderAfterRefresh`.
 */
fun olderAfterRefresh(previousFirst: List<ThreadSummary>, older: List<ThreadSummary>, fresh: List<ThreadSummary>): List<ThreadSummary> {
    val shown = fresh.mapTo(HashSet<String>()) { it.id }
    val seen = HashSet<String>()
    return (previousFirst.filter { it.id.startsWith("hermes-") } + older).filter { it.id !in shown && seen.add(it.id) }
}

data class ModelChoice(
    val id: String,
    val label: String,
    /** null for codex-native models; 'claude' routes to the second engine. */
    val provider: String?,
    val upstream: String? = null,
    /** True when that pool has no live keys (fund-dry / breaker open). */
    val dry: Boolean = false,
)

/** ai-proxy key-pool health, joined server-side from its `/health`. */
data class ProxyHealth(val reachable: Boolean, val pools: Int, val dry: Int)

data class ModelCatalog(
    val models: List<ModelChoice>,
    val proxy: ProxyHealth?,
    /** Operator-declared known-good model for fresh clients. */
    val suggested: ModelChoice?,
    /** The helm's hermes default route; null when an older helm doesn't report it. */
    val hermesDefault: HermesDefault? = null,
)

/**
 * `GET /api/models` → `hermesDefault`: the route fresh hermes threads land on.
 * `pinned` means a retry that completed on an alternative route re-pointed it
 * (`since` / `reason` say when and why); otherwise `model` is the env default.
 */
data class HermesDefault(
    val model: String,
    val env: String?,
    val pinned: Boolean,
    val since: Long? = null,
    val reason: String? = null,
)

data class Peer(val name: String, val url: String)

data class Suggestion(val text: String, val count: Int, val reason: String? = null)

/** One gateway skill, as the composer's `/` palette lists it. */
data class Skill(val name: String, val description: String, val category: String)

/** `note` explains a null result the probe can't express — e.g. "engine — no probe". */
data class PingResult(
    val ok: Boolean?,
    val ms: Long?,
    val error: String? = null,
    val note: String? = null,
)

data class DirEntry(val fileName: String, val isDirectory: Boolean)

data class ClaudeSession(
    /** Tiller thread id (`claude-<sessionId>`) — feed it to openThread. */
    val id: String,
    val sessionId: String,
    val title: String,
    val cwd: String?,
    val updatedAt: Long,
    /** kind/state when a terminal holds the session live right now. */
    val liveState: String?,
    /** Which wrapper owns the live terminal (fable/klaude/qlaude/claude…). */
    val wrapper: String?,
    /** A terminal holds this session AND that terminal is headed (visible). */
    val live: Boolean,
    /**
     * Running, but its terminal is not headed — no visible window owns it.
     * Still attachable: opening it resumes read/write, same as a headed one.
     * Without this the phone can't tell a running agent from a dead
     * transcript, which is the whole "control an already-running session" gap.
     */
    val detached: Boolean = false,
    /** Compositor address of the terminal window that heads this session, when known. */
    val window: String? = null,
    /** That window's title (the tmux session name once the wrappers set it). */
    val windowTitle: String? = null,
    // ---- optional agent fields (2026-09-20 contract extension; older helms omit them → null)
    /** The agent's self-reported name (Claude Code `agents --json`), when the helm knows it. */
    val agentName: String? = null,
    /** "busy" | "idle" as the helm last observed it; null when unknown. */
    val agentStatus: String? = null,
    /** Epoch ms when `agentStatus` was observed. */
    val agentStatusAt: Long? = null,
    /** The last human prompt this session received, trimmed by the helm to ≤120 chars. */
    val lastPrompt: String? = null,
    /** Model id the session runs on, when the helm can tell. */
    val model: String? = null,
    /** Epoch ms when the session process started. */
    val startedAt: Long? = null,
    /**
     * Registry status `waiting` — blocked on the owner (a permission prompt, a question) — and
     * on what, when the helm knows. `agentStatus` stays null for it (busy/idle only).
     */
    val waitingFor: String? = null,
)

/**
 * Presence, not history: an agent is running whether or not a visible terminal
 * owns it. Both kinds are attachable, so both belong in the running panel —
 * only a session that is neither belongs in searchable history.
 */
val ClaudeSession.running: Boolean get() = live || detached

data class QueuedMessage(
    val id: String,
    val threadId: String,
    val clientId: String,
    val text: String,
    val createdAt: Long,
)

data class TerminalInfo(
    val available: Boolean,
    val kind: String? = null,
    val label: String? = null,
    val takeover: TakeoverLease? = null,
)

data class TakeoverLease(
    val pid: Long,
    val procStart: Long,
)
