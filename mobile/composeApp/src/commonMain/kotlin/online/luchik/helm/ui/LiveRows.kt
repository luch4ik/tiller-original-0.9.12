package online.luchik.helm.ui

import online.luchik.helm.state.ClaudeSession
import online.luchik.helm.state.ago
import online.luchik.helm.state.homely

/**
 * The drawer's "Live on laptop" rows, reduced to data (design 2026-09-20,
 * "Sessions first"). Everything here is pure so the row vocabulary — status
 * word, age, fallbacks for helms that do not send the agent fields yet — is
 * unit-tested away from Compose. [ThreadsDrawer] only draws what it is given.
 */
data class LiveRow(
    /** Tiller thread id (`claude-<sessionId>`) — what a tap opens. */
    val id: String,
    /** The agent's name (tmux session / wrapper name), falling back to the session title. */
    val name: String,
    /** Wrapper (else model) that owns the terminal — machine text, drawn mono. Null → no chip. */
    val chip: String?,
    /** [STATUS_BUSY], [STATUS_IDLE], [STATUS_DETACHED] or "waiting[ · what]" — the word before " · age". */
    val status: String,
    val busy: Boolean,
    /** Running with no headed terminal: amber dot, no pulse. */
    val detached: Boolean,
    /** `ago(max(agentStatusAt, updatedAt))`; "" when neither is known. */
    val age: String,
    /** Last prompt (else the cwd, `~/tiller`) on one line; null → the row has no second line. */
    val prompt: String?,
    /** Row 2's mono trailer: "detached" when the row is detached but row 1 says busy/idle. */
    val trailer: String?,
    /** Compositor address of the heading terminal — the desktop's Focus terminal target. */
    val window: String?,
    /** Blocked on the owner (registry `waiting`): the row says so, with [status] naming on what. */
    val waiting: Boolean = false,
    /** The model the session runs on, short ("opus 5.5"); null when the helm does not say. */
    val model: String? = null,
)

private val liveModelPattern = Regex("(opus|sonnet|haiku|fable)[-_ ]?(\\d+)(?:[-.](\\d{1,2})(?!\\d))?", RegexOption.IGNORE_CASE)

/** `claude-opus-5-5` → `opus 5.5`, `us.anthropic.claude-sonnet-5-v1:0` → `sonnet 5`; other ids as the picker shows them. */
fun liveModelLabel(model: String): String {
    liveModelPattern.find(model)?.let { m ->
        val minor = m.groupValues[3].takeIf { it.isNotEmpty() }?.let { ".$it" }.orEmpty()
        return "${m.groupValues[1].lowercase()} ${m.groupValues[2]}$minor"
    }
    return modelLabel(model).substringAfterLast('/').removePrefix("claude-").ifBlank { model }
}

const val STATUS_BUSY = "busy"
const val STATUS_IDLE = "idle"
const val STATUS_DETACHED = "detached"
const val STATUS_WAITING = "waiting"

/** Rows shown before the "All N live sessions" toggle takes over. */
const val LIVE_ROWS_CAP = 6

private val whitespaceRun = Regex("\\s+")

/**
 * The status word. The helm's `agentStatus` wins when it is one of the two known
 * words; then a session blocked on the owner (registry `waiting`, which the helm
 * keeps out of `agentStatus`) reads "waiting · <what>" as the web drawer says it;
 * otherwise the legacy `live.state` ("busy"/"idle"), otherwise presence: a
 * detached session reads "detached", a headed one "idle".
 */
fun liveStatus(
    agentStatus: String?,
    /** Headed presence — kept in the signature so call sites read as (status, live, detached). */
    @Suppress("UNUSED_PARAMETER") live: Boolean,
    detached: Boolean,
    liveState: String? = null,
    /** On what the session waits; the helm sends it only while the registry says `waiting`. */
    waitingFor: String? = null,
): String {
    val known = setOf(STATUS_BUSY, STATUS_IDLE)
    agentStatus?.trim()?.lowercase()?.takeIf { it in known }?.let { return it }
    val what = waitingFor?.trim()?.takeIf { it.isNotEmpty() }
    if (what != null || liveState?.trim()?.lowercase() == STATUS_WAITING) {
        return if (what != null) "$STATUS_WAITING · $what" else STATUS_WAITING
    }
    liveState?.trim()?.lowercase()?.takeIf { it in known }?.let { return it }
    // Presence: detached wins over a stale `live` (the server sends `live` for headed
    // terminals only, so both being true is a transitional snapshot at most).
    return if (detached) STATUS_DETACHED else STATUS_IDLE
}

/**
 * Timestamps in this protocol are Unix seconds; a helm that sends milliseconds
 * for the new `agentStatusAt` must not produce a "16000mo" age. Anything past
 * 1e11 (year 5138 in seconds) is read as milliseconds.
 */
fun toUnixSeconds(t: Long): Long = if (t > 100_000_000_000L) t / 1000 else t

/** `ago(max(agentStatusAt, updatedAt))` — the later of "status changed" and "transcript touched". */
fun liveAge(agentStatusAt: Long?, updatedAt: Long, nowMs: Long): String {
    val statusAt = agentStatusAt?.takeIf { it > 0 }?.let(::toUnixSeconds) ?: 0L
    return ago(maxOf(statusAt, toUnixSeconds(updatedAt)), nowMs)
}

/** One line of the last prompt, whitespace collapsed and capped; null when blank. */
fun promptLine(lastPrompt: String?, max: Int = 160): String? {
    val line = lastPrompt?.replace(whitespaceRun, " ")?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return if (line.length > max) line.take(max - 1) + "…" else line
}

/** Row 2 text: the last prompt, else the working directory shortened (`~/tiller`). */
fun liveSubtitle(lastPrompt: String?, cwd: String?): String? =
    promptLine(lastPrompt) ?: cwd?.takeIf { it.isNotBlank() }?.let { homely(it) }

fun liveRowOf(s: ClaudeSession, nowMs: Long): LiveRow {
    val status = liveStatus(s.agentStatus, s.live, s.detached, s.liveState, s.waitingFor)
    return LiveRow(
        id = s.id,
        name = s.agentName?.trim()?.takeIf { it.isNotEmpty() } ?: s.title,
        chip = (s.wrapper?.takeIf { it.isNotBlank() } ?: s.model?.takeIf { it.isNotBlank() })?.let(::shortWrapper),
        status = status,
        busy = status == STATUS_BUSY,
        detached = s.detached,
        age = liveAge(s.agentStatusAt, s.updatedAt, nowMs),
        prompt = liveSubtitle(s.lastPrompt, s.cwd),
        trailer = if (s.detached && status != STATUS_DETACHED) STATUS_DETACHED else null,
        window = s.window,
        waiting = status.startsWith(STATUS_WAITING),
        model = s.model?.trim()?.takeIf { it.isNotEmpty() }?.let(::liveModelLabel),
    )
}

/** Busy rows first, otherwise the helm's order (stable) — a busy agent is never hidden behind the cap. */
fun orderLiveRows(rows: List<LiveRow>): List<LiveRow> = rows.sortedByDescending { it.busy }

/** The rows on screen: all of them when expanded or when there are at most [LIVE_ROWS_CAP]. */
fun visibleLiveRows(rows: List<LiveRow>, expanded: Boolean): List<LiveRow> =
    if (expanded || rows.size <= LIVE_ROWS_CAP) rows else rows.take(LIVE_ROWS_CAP)

/** Whether the "All N live sessions" / "Show fewer sessions" toggle is needed. */
fun liveRowsOverflow(rows: List<LiveRow>): Boolean = rows.size > LIVE_ROWS_CAP

fun busyCount(rows: List<LiveRow>): Int = rows.count { it.busy }

/** `claude-bedrock` → `bedrock`: the family prefix is noise beside the agent name; other wrappers keep their name. */
fun shortWrapper(wrapper: String): String = wrapper.removePrefix("claude-").ifBlank { wrapper }
