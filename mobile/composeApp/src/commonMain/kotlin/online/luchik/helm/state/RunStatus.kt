package online.luchik.helm.state

/**
 * The live status line under a running turn (C7). One pure function, so the phone says exactly
 * what the web client says. The line it replaces read "Working — waiting for the next update"
 * whenever no item was active: no phase, no clock, and it never escalated, so a stalled model
 * looked the same as a working one.
 */
enum class RunPhase { Sending, Thinking, Writing, Plan, Tool, Approval, Clarify, Quiet, Stopping, StopUnconfirmed, Offline, AuthRequired }

/** What the line offers besides its words. */
enum class RunAction { Stop, Retry, MarkStopped }

data class RunStatus(val phase: RunPhase, val label: String, val actions: List<RunAction> = emptyList())

/** No turn event for this long (pings are not turn events) and the line says the model may be stuck. */
const val RUN_QUIET_MS = 45_000L

/** A stop the engine has not settled after this long is reported as unconfirmed, with a way out. */
const val STOP_CONFIRM_MS = 10_000L

/** The status line's clock: "12s", "1m 05s", "1h 02m". */
fun formatRunClock(ms: Long): String {
    val seconds = ms.coerceAtLeast(0) / 1000
    if (seconds < 60) return "${seconds}s"
    val minutes = seconds / 60
    if (minutes < 60) return "${minutes}m ${(seconds % 60).toString().padStart(2, '0')}s"
    return "${minutes / 60}h ${(minutes % 60).toString().padStart(2, '0')}m"
}

/** Item types that are the model's own output; everything else active is a tool row. */
private val MODEL_ITEMS = setOf("agentMessage", "reasoning", "plan")

/**
 * What the line says right now, or null when there is nothing to say (online, nothing running).
 *
 * Precedence: a lost session or connection outranks everything (no live claim survives it); then
 * the operator's own stop; then the turn waiting on the operator, which is silent by design and
 * must never read as stuck; then silence; then what the model is doing.
 *
 * Silence is measured from [progressAt] — the last turn event, or the moment this client started
 * watching the run (a send, a reconnect). While a tool row is active its own clock is the signal
 * and a long silent command is normal, so only the helm's `tiller/turnStalled` ([stalledForMs])
 * escalates it. A watched terminal session is not this client's turn to stop or retry.
 */
fun runStatus(
    conn: ConnState,
    running: Boolean,
    now: Long,
    /** The send left and nothing (turn/started, an item) has answered it yet. */
    awaitingTurn: Boolean = false,
    activeItemType: String? = null,
    /** The active tool row's own activity line; the inline line is not drawn for tools. */
    toolLabel: String = "",
    approvalPending: Boolean = false,
    clarifyPending: Boolean = false,
    watching: Boolean = false,
    turnStartedAt: Long? = null,
    progressAt: Long? = null,
    stalledForMs: Long? = null,
    /** The helm's stall report says its gateway still runs this turn (`alive`): still working, not stuck. */
    stalledAlive: Boolean = false,
    stopRequestedAt: Long? = null,
): RunStatus? {
    if (conn == ConnState.AuthRequired) return RunStatus(RunPhase.AuthRequired, "Sign in required")
    if (conn != ConnState.Online) return RunStatus(RunPhase.Offline, "Reconnecting…")
    if (!running) return null
    if (stopRequestedAt != null) {
        return if (now - stopRequestedAt < STOP_CONFIRM_MS) RunStatus(RunPhase.Stopping, "Stopping…")
        else RunStatus(RunPhase.StopUnconfirmed, "Couldn't confirm the stop", listOf(RunAction.MarkStopped))
    }
    if (approvalPending) return RunStatus(RunPhase.Approval, "Needs your approval")
    if (clarifyPending) return RunStatus(RunPhase.Clarify, "Needs your answer")
    val tool = activeItemType != null && activeItemType !in MODEL_ITEMS
    if (!watching) {
        val silent = progressAt?.let { (now - it).coerceAtLeast(0) }
        if (stalledForMs != null && stalledAlive) {
            // Compressing context or reading photos streams nothing for minutes; a retry would
            // start the same slow work over, so Stop is the one way out. Same words as the web.
            return RunStatus(
                RunPhase.Quiet,
                "Still working · no updates for ${formatRunClock(maxOf(silent ?: 0L, stalledForMs))}",
                listOf(RunAction.Stop),
            )
        }
        if (stalledForMs != null || (silent != null && silent >= RUN_QUIET_MS && !tool)) {
            val quietFor = maxOf(silent ?: 0L, stalledForMs ?: 0L)
            return RunStatus(
                RunPhase.Quiet,
                "No updates for ${formatRunClock(quietFor)} — the model may be stuck",
                listOf(RunAction.Stop, RunAction.Retry),
            )
        }
    }
    return when {
        awaitingTurn && activeItemType == null -> RunStatus(RunPhase.Sending, "Sending…")
        activeItemType == "agentMessage" -> RunStatus(RunPhase.Writing, "Writing reply")
        activeItemType == "plan" -> RunStatus(RunPhase.Plan, "Updating plan")
        tool -> RunStatus(RunPhase.Tool, toolLabel)
        else -> RunStatus(
            RunPhase.Thinking,
            turnStartedAt?.let { "Thinking · ${formatRunClock(now - it)}" } ?: "Thinking",
        )
    }
}
