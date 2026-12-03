package online.luchik.helm.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.Media
import online.luchik.helm.PickedFile
import online.luchik.helm.FilePickResult
import online.luchik.helm.MAX_ATTACHMENT_BATCH_BYTES
import online.luchik.helm.MAX_ATTACHMENT_COUNT
import online.luchik.helm.attachmentSizeError
import online.luchik.helm.RecordingMeta
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.HelmEvent
import online.luchik.helm.net.HelmError
import online.luchik.helm.net.StreamStatus

/**
 * The one object wiring the wire to the screen — a port of web `useHelm`:
 * owns the SSE pump, the open transcript, the thread/session catalogues,
 * per-device prefs, and every action the UI can take.
 */
/**
 * Which "the operator has picked a model by hand" flag this build honours.
 * Bumping the suffix re-runs the one-time adoption of the helm's suggested
 * default on devices that already carry an older manual pick — the way an
 * owner-level routing change (hermes becoming the default gateway) reaches
 * phones that have been driven through the picker for weeks.
 */
internal const val MODEL_CHOSEN_KEY = "modelChosen2"

data class PendingAttachment(
    val id: String,
    val name: String,
    val size: Int,
    val isImage: Boolean,
    val path: String? = null,
    val error: String? = null,
)

/** The upstream contract has localImage, not a generic file input variant. */
internal fun attachmentIsImage(name: String): Boolean =
    name.substringAfterLast('.', "").lowercase() in setOf("jpg", "jpeg", "png", "gif", "webp")

internal fun attachmentInput(attachment: PendingAttachment): JsonObject {
    val path = requireNotNull(attachment.path)
    return buildJsonObject {
        if (attachment.isImage) {
            put("type", "localImage")
            put("path", path)
            put("name", attachment.name)
        } else {
            // Keep the reference visible and parsable by the existing inline viewers.
            val name = attachment.name.map { if (it in "[]\r\n\\") '_' else it }.joinToString("")
            val target = path.replace("<", "%3C").replace(">", "%3E").replace("\n", "%0A").replace("\r", "%0D")
            put("type", "text")
            put("text", "Attached file: [$name]($target)\nThis is a host-file reference; use available file tools to inspect it. Native model support for this file type is not implied.")
            put("text_elements", buildJsonArray {})
        }
    }
}

internal fun terminalAttachmentInput(attachment: PendingAttachment): JsonObject = buildJsonObject {
    put("type", "localImage")
    put("path", requireNotNull(attachment.path))
    put("name", attachment.name)
}

internal fun hermesSkillPrompt(skillName: String, arguments: String): String {
    val rest = arguments.trim()
    return if (rest.isEmpty()) "use the $skillName skill" else "use $skillName: $rest"
}

internal fun skillNeedsFreshHermesThread(threadId: String?): Boolean =
    threadId?.startsWith("hermes-") != true

private fun routeIdentity(choice: ModelChoice?): String = when {
    choice == null -> "hermes"
    choice.provider == "hermes" -> "hermes"
    choice.provider == "claude" -> "claude"
    else -> "codex:${choice.provider ?: "native"}"
}

/** Engine and Codex provider routes are fixed at thread/start, so changing either opens a new chat. */
internal fun routeNeedsFreshThread(
    threadId: String?,
    currentChoice: ModelChoice?,
    nextChoice: ModelChoice?,
): Boolean {
    if (threadId == null) return false
    val openEngine = when {
        threadId.startsWith("hermes-") -> "hermes"
        threadId.startsWith("claude-") -> "claude"
        else -> "codex"
    }
    val nextRoute = routeIdentity(nextChoice)
    if (openEngine != nextRoute.substringBefore(':')) return true
    if (openEngine == "hermes") return (currentChoice?.id ?: "hermes-agent") != (nextChoice?.id ?: "hermes-agent")
    return openEngine == "codex" && routeIdentity(currentChoice) != nextRoute
}

/**
 * A Hermes conversation moves to another Hermes model in place (`thread/model/set`, from its next
 * turn); every other route change still needs a fresh thread. Mirrors web `canRepinThread`.
 */
internal fun canRepinThread(threadId: String?, nextChoice: ModelChoice?): Boolean =
    threadId?.startsWith("hermes-") == true && (nextChoice == null || nextChoice.provider == "hermes")

/** Thread-tagged events must never repopulate a chat after it was reset/switched. */
internal fun eventTargetsOpenThread(openThreadId: String?, eventThreadId: String?): Boolean =
    eventThreadId == null || eventThreadId == openThreadId

/** The operator navigated while an engine call was in flight: the reply is dropped, not applied. */
internal class StaleConversation : CancellationException("Thread navigation changed before the engine answered.")

/** How often a visible app re-checks whether the session bearer is due for renewal. */
private const val SESSION_CHECK_MS = 60L * 60 * 1000
private const val TERMINAL_POLL_MS = 2_500L
private const val TERMINAL_POLL_MAX_MS = 30_000L
private const val TERMINAL_RESUME_FALLBACK_MS = 10_000L
/** A `tiller/sessions` push younger than this makes the presence poll redundant. */
internal const val SESSIONS_LIVE_WINDOW_MS = 45_000L
/** Read-only thread quiet for this long → one `thread/status` to confirm the terminal still holds it. */
internal const val LIVE_ACTIVITY_QUIET_MS = 60_000L
/** Old-helm steer fallback: how long the TUI gets to settle at its prompt after Escape. */
internal const val TERMINAL_STEER_SETTLE_MS = 1_200L

/** How the current `sessions` list arrived: the `tiller/sessions` push or the `/api/claude/sessions` poll. */
enum class SessionsSource { Poll, Push }

/**
 * The helm's change marker for a live terminal rollout — `rolloutMtime` /
 * `rolloutSize` when it reports them, else null so the caller falls back to a
 * slow periodic resume. Clock-like fields (`observedAt`) are deliberately not
 * part of it: they move on every poll.
 */
internal fun terminalChangeMarker(status: JsonObject): String? {
    status["rolloutVersion"]?.takeUnless { it is JsonNull }?.let { return it.toString() }
    val parts = listOf("rolloutMtime", "rolloutSize")
        .mapNotNull { key -> status[key]?.takeUnless { it is JsonNull }?.toString() }
    return parts.takeIf { it.isNotEmpty() }?.joinToString(":")
}

class HelmSession(
    val client: HelmClient,
    parent: CoroutineScope,
    /**
     * Whether this session's surface is on screen: the live stream, terminal poller and renewal
     * check run only while it is. The phone activity and the Android Auto host each pass their
     * own, so a phone left in the pocket stops streaming while the car shows Tiller (and the other
     * way round); desktop and iOS keep the shared [online.luchik.helm.VoicePresentation.foreground].
     */
    private val visibility: kotlinx.coroutines.flow.Flow<Boolean> = online.luchik.helm.VoicePresentation.foreground,
) {

    /**
     * Own child scope: the pump, the terminal poller and every fetch end with
     * `close()` when the App replaces or drops this session, instead of living
     * on in the app-wide scope and writing into a transcript nobody shows.
     */
    private val scope = CoroutineScope(parent.coroutineContext + SupervisorJob(parent.coroutineContext[Job]))

    val chat = ChatStore()
    val home = HomeState(client, scope)

    init {
        // A laptop-hop refusal is not proof that this phone lost its session.
        // Confirm with the owner helm before opening the pairing screen.
        client.onUnauthorized = { confirmAuth() }
        // A held send fires itself once its uploads land and the run it waited on ends.
        scope.launch {
            androidx.compose.runtime.snapshotFlow { listOf(uploading, chat.running, attachmentSending, pendingAttachments.size) }
                .collect { releaseHeldSend() }
        }
    }

    private var authCheck: Job? = null
    private fun confirmAuth() {
        if (authCheck?.isActive == true) return
        authCheck = scope.launch {
            if (runCatching { client.confirmedAuth() }.getOrNull() == false) conn = ConnState.AuthRequired
        }
    }

    var paused by mutableStateOf(false)
        private set
    var connectionTroubleVisible by mutableStateOf(false)
        private set
    val displayConn: ConnState get() = if (conn == ConnState.AuthRequired || connectionTroubleVisible) conn else ConnState.Online
    private var reconnectGrace: Job? = null
    private fun reconnectAfterGrace() {
        if (reconnectGrace?.isActive == true) return
        reconnectGrace = scope.launch {
            delay(1_500)
            if (!paused && conn != ConnState.AuthRequired) {
                connectionTroubleVisible = true
                conn = if (everOpened) ConnState.Reconnecting else ConnState.Connecting
            }
        }
    }

    /** Cancel everything this session started. Safe to call more than once. */
    fun close() {
        scope.cancel()
        ToolNarration.clear(client)
    }

    var conn by mutableStateOf(ConnState.Connecting)
        private set

    /** Approvals are engine-global; they survive thread switches. */
    val approvals = mutableStateListOf<Approval>()
    /** Bumps when an approval lands — the dock buzzes off it. */
    var approvalNonce by mutableStateOf(0)
        private set
    /**
     * Approvals whose decision is on the wire, with the verdict sent: the card stays up (buttons
     * disabled, "Sending…") until the helm takes it. Removing it first hid a run that was still
     * blocked whenever the POST failed — the card only came back on the next reconnect.
     */
    val decidingApprovals = mutableStateMapOf<Long, Verdict>()
    /** Why a decision did not land, by approval id. The card stays and its buttons retry. */
    val approvalErrors = mutableStateMapOf<Long, String>()

    /** The hermes agent's clarifying questions, waiting on the human. */
    val clarifies = mutableStateListOf<Clarify>()
    var clarifyNonce by mutableStateOf(0)
        private set

    var threads by mutableStateOf<List<ThreadSummary>>(emptyList())
        private set
    /** The drawer's first page as the helm last listed it; [threads] adds the paged-in older rows. */
    private var firstPageThreads: List<ThreadSummary> = emptyList()
    /** Hermes conversations paged in past the first page ("load older"), newest first. */
    private var olderThreads: List<ThreadSummary> = emptyList()
        set(value) {
            field = value
            threads = mergeThreadPages(firstPageThreads, value)
        }
    /** The owner paged past the first page: the cursor is theirs, and a refresh keeps those rows. */
    private var pagedOlder = false
    /** Where older Hermes conversations continue; null when none are left (or the helm cannot page). */
    var hermesCursor by mutableStateOf<String?>(null)
        private set
    var olderThreadsLoading by mutableStateOf(false)
        private set
    var olderThreadsError by mutableStateOf<String?>(null)
        private set
    var threadsLoaded by mutableStateOf(false)
        private set
    var threadsLoading by mutableStateOf(false)
        private set
    var threadsError by mutableStateOf<String?>(null)
        private set
    var sessions by mutableStateOf<List<ClaudeSession>>(emptyList())
        private set
    /**
     * Why the last presence fetch (`/api/claude/sessions`) did not land: status, timeout or an
     * unreadable envelope. The drawer shows it where the "Live on laptop" group would be, so a
     * missing group says why instead of looking like "nothing is running" (AUDIT-2026-09-20,
     * device matrix flow 15). Null after a successful fetch or when laptop sessions are off.
     */
    var laptopConnected by mutableStateOf<Boolean?>(null)
        private set
    var sessionsStale by mutableStateOf(false)
        private set
    var sessionsListedAt by mutableStateOf<Long?>(null)
        private set
    val laptopUnavailable: Boolean get() = laptopConnected == false || sessionsStale || sessionsError != null

    fun waitingThreadIds(): Set<String> = (approvals.mapNotNull { it.params.str("threadId") ?: it.params.str("thread_id") } + clarifies.mapNotNull { it.threadId }).toSet()

    var sessionsError by mutableStateOf<String?>(null)
        private set
    /** Wall-clock ms when `sessions` last changed hands (push or poll); 0 before the first. */
    var sessionsUpdatedAt by mutableStateOf(0L)
        private set
    /** Which path delivered the current `sessions`; null before the first delivery. */
    var sessionsSource by mutableStateOf<SessionsSource?>(null)
        private set
    /** Bumps on every accepted push so a poll that finishes later cannot overwrite a newer list. */
    private var sessionsPushSeq = 0
    /**
     * The helm is pushing presence (`tiller/sessions`, 2026-09-20+) and a push landed within
     * [SESSIONS_LIVE_WINDOW_MS]: the drawer can skip its periodic `refreshThreads()` for
     * presence and drop to a slow fallback. Reads snapshot state, so a push recomposes it; the
     * 45 s expiry itself is only observed when re-read (a poll tick, a recomposition).
     */
    val sessionsLive: Boolean
        get() = sessionsSource == SessionsSource.Push && nowMs() - sessionsUpdatedAt < SESSIONS_LIVE_WINDOW_MS
    var peers by mutableStateOf<List<Peer>>(emptyList())
        private set

    fun setLaptopSessionsEnabled(show: Boolean) {
        AppPreferences.updateLaptopSessions(show)
        if (!show) {
            val machineIds = sessions.map { it.id }.toSet()
            sessions = emptyList()
            sessionsError = null
            sessionsSource = null
            threads = threads.filter { it.id.startsWith("hermes-") || it.tillerOwned }
            if (chat.readOnly || chat.threadId?.startsWith("terminal-") == true || chat.threadId in machineIds) newThread()
        }
        scope.launch { refreshThreads() }
    }

    /** Settings asked to forget this helm — the App tears the session down. */
    var forgetRequested by mutableStateOf(false)

    // ------------------------------------------------------------ self-update

    /** A newer APK is published on this helm: its versionName. */
    var updateAvailable by mutableStateOf<String?>(null)
        private set

    /** Result line for the settings "check for updates" row. */
    var updateStatus by mutableStateOf<String?>(null)
        private set

    /** The feed entry behind [updateAvailable]; the Android Auto installer verifies against it. */
    private var offeredUpdate: NativeUpdate? = null

    /** Banner line while an Android Auto update downloads, verifies or fails; null otherwise. */
    var updateProgress by mutableStateOf<String?>(null)
        private set
    /** An Android Auto build whose install record Android Auto would reject (checkAndroidAutoRecord). */
    var installRecordWarning by mutableStateOf<String?>(null)
        private set
    /** True while that install runs: the banner hides its actions instead of offering a second one. */
    var updateBusy by mutableStateOf(false)
        private set
    private var installJob: Job? = null

    // --------------------------------------------------------------- gate

    /** Dedicated PalGate route. Acceptance is not confirmation of physical position. */
    var gateState by mutableStateOf<String?>(null)
        private set

    /**
     * Home suggestions, fetched once per app session and refreshed at most every ten minutes; null
     * until the first fetch lands. Kept here, not in the hero, so a return to the empty chat shows
     * the same list at once instead of starters → fetch → jump (owner 2026-09-20: "jank on
     * transition suggestion before load and after load empty chat").
     */
    var suggestions by mutableStateOf<List<Suggestion>?>(null)
        private set
    private var suggestionsAt = 0L
    private var suggestionsJob: Job? = null
    fun ensureSuggestions() {
        if (suggestionsJob?.isActive == true) return
        if (suggestions != null && nowMs() - suggestionsAt < 10 * 60_000L) return
        suggestionsJob = scope.launch {
            val fetched = kotlinx.coroutines.withTimeoutOrNull(6000) { client.listSuggestions() }.orEmpty()
            suggestions = fetched
            suggestionsAt = nowMs()
        }
    }

    /**
     * The pinned row taps `btzet`, the main gate, at any hour; holding it opens a small menu
     * for `shlomi` (gate שלומי 15) and `trio` (the third gate, Site C). `auto` still exists for
     * the CLI (07:00-14:59 -> `trio`, otherwise `btzet`), but no app row sends it.
     */
    fun openGate(gate: String = "btzet") {
        if (gateState == "opening") return
        gateState = "opening"
        scope.launch {
            try {
                val result = client.openGate(gate)
                // `auto` names no gate: say the one the helm actually chose.
                val opened = (result["gate"] as? kotlinx.serialization.json.JsonPrimitive)
                    ?.takeIf { it.isString }?.content ?: gate.takeIf { it != "auto" }
                gateState = "sent · " + gateName(opened)
            } catch (err: Exception) {
                gateState = err.message ?: "the gate did not answer"
            }
            delay(4000)
            if (gateState != "opening") gateState = null
        }
    }

    /**
     * Conversation epoch: bumps when the operator opens another thread or starts
     * a fresh one — never when a lazily started thread merely acquires its id.
     * Screen state that belongs to one conversation (draft, scroll, unseen count,
     * pending attachments) keys off this, and a stale thread start that finishes
     * after a navigation is discarded by comparing against it.
     */
    var conversation by mutableIntStateOf(0)
        private set
    var restoringThread by mutableStateOf(true)
        private set

    // ------------------------------------------------------------- skills

    /** Gateway skill catalogue backing the composer's `/` palette. */
    var skills by mutableStateOf<List<Skill>>(emptyList())
        private set

    fun loadSkills() {
        if (skills.isNotEmpty()) return
        scope.launch { skills = client.listSkills() }
    }

    /**
     * Skills belong to the Hermes gateway, not to whichever coding engine the
     * operator currently has open. Keep an existing Hermes conversation in
     * place; otherwise make a fresh, visibly selected Hermes thread before the
     * turn starts so both routing and reply provenance are unambiguous.
     */
    fun runSkill(skill: Skill, arguments: String = "") {
        val prompt = hermesSkillPrompt(skill.name, arguments)
        if (!skillNeedsFreshHermesThread(chat.threadId)) {
            if (chat.running && pendingImage == null) steer(prompt) else send(prompt)
            return
        }

        val epoch = conversation
        scope.launch {
            runCatching {
                val (id, cwd) = client.startThread(buildJsonObject { put("engine", "hermes") })
                    ?: throw IllegalStateException("the gateway did not open a thread")
                // The operator navigated while the gateway was opening: that
                // thread must not replace the conversation they moved to.
                if (conversation != epoch) return@launch
                Storage.put("threadId", id)
                chat.resetTo(id, cwd, keepUsage = false)
                chat.routeLabel = suggestedModel?.takeIf { it.provider == "hermes" }?.label ?: "Hermes"
                send(prompt)
            }.onFailure { err ->
                if (conversation == epoch) chat.notice = Notice(NoticeKind.Error, err.message ?: "the gateway did not run that skill")
            }
        }
    }

    fun checkUpdates(manual: Boolean = false) {
        val platform = online.luchik.helm.appPlatform()
        if (platform == "desktop") {
            if (manual) updateStatus = "Updates are managed by the desktop installation."
            return
        }
        if (manual) updateStatus = "checking for updates…"
        scope.launch {
            val mine = online.luchik.helm.appVersionCode()
            val channel = online.luchik.helm.appChannel()
            val manifest = client.appManifest()
            // A feed for another channel (a plain build offered to an Android Auto install, say)
            // or without what a verified install needs is no offer at all.
            val update = manifest?.let { if (platform == "android") parseNativeUpdate(it, channel) else null }
            val code = if (platform == "android") update?.versionCode ?: 0L else manifest?.long("versionCode") ?: 0L
            val name = if (platform == "android") update?.versionName else manifest?.str("versionName")
            when {
                manifest == null || name == null || code <= 0 ->
                    if (manual) updateStatus = "could not check for updates — try again"
                // The dev harness reports 0 — never offer it an APK.
                mine > 0 && code > mine -> {
                    // versionName barely moves (0.9.2 for weeks) while every publish bumps the
                    // build number (minutes since the epoch), so name the build and its age.
                    val built = if (platform == "android") ago(code * 60, nowMs()) else ""
                    offeredUpdate = update
                    updateAvailable = "build $code" + (if (built.isNotEmpty()) " · $built" else "")
                    if (manual) updateStatus = "build $code (v$name${if (built.isNotEmpty()) ", $built" else ""}) is ready — " +
                        if (platform == "ios") "open the banner for SideStore updates" else "tap the banner to install"
                }
                else -> {
                    updateAvailable = null
                    offeredUpdate = null
                    if (manual) updateStatus = "up to date · v${online.luchik.helm.appVersionName()} · build ${mine}" +
                        (androidAutoRecordLine()?.let { " · $it" } ?: "")
                }
            }
        }
    }

    fun dismissUpdate() {
        if (installJob?.isActive == true) return
        updateAvailable = null
        updateProgress = null
        installRecordWarning = null
    }

    /**
     * An Android Auto build is only listed by Android Auto while its install record names Google
     * Play (see installAndroidAutoUpdate). Say so as soon as the app opens when it does not: the car
     * would simply not show Tiller, with no hint why.
     */
    private fun checkAndroidAutoRecord() {
        val record = online.luchik.helm.androidAutoInstallRecord() ?: return
        installRecordWarning = if (record.accepted) null else "Android Auto will hide Tiller: installed by ${record.installer ?: "unknown"}" +
            (record.initiating?.let { " via $it" } ?: "") + ". Reinstall with KingInstaller (classic mode)."
    }

    /** The settings row's note on the Android Auto record; null on builds without one. */
    private fun androidAutoRecordLine(): String? {
        val record = online.luchik.helm.androidAutoInstallRecord() ?: return null
        return if (record.accepted) "Android Auto record OK" else "Android Auto record broken (${record.installer ?: "unknown"}) — reinstall with KingInstaller classic"
    }

    /**
     * Android installer or iOS SideStore instructions; iOS cannot self-install. An Android Auto
     * build never goes through the browser: the system installer it reaches that way records
     * itself as the installer and Android Auto hides Tiller again, so it downloads, verifies and
     * installs in-app instead (installAndroidAutoUpdate).
     */
    fun installUpdate() {
        val platform = online.luchik.helm.appPlatform()
        val channel = online.luchik.helm.appChannel()
        if (platform == "android" && channel == CHANNEL_AUTO) {
            val update = offeredUpdate ?: return
            if (installJob?.isActive == true) return
            updateBusy = true
            updateProgress = "Preparing update…"
            installJob = scope.launch {
                try {
                    online.luchik.helm.installAndroidAutoUpdate(client, update) { line -> updateProgress = line }
                } catch (cancelled: CancellationException) {
                    updateProgress = null
                    throw cancelled
                } catch (err: Exception) {
                    updateProgress = err.message ?: "The update could not be installed. Try again."
                } finally {
                    updateBusy = false
                }
            }
            return
        }
        updateInstallUrl(platform, client.baseUrl, channel)?.let { online.luchik.helm.openUrl(it) }
    }

    // ------------------------------------------------------------------ prefs

    var model by mutableStateOf(loadModel())
        private set
    var modeId by mutableStateOf(Storage.get("mode") ?: DEFAULT_MODE)
        private set
    var effort by mutableStateOf(Storage.get("effort") ?: "medium")
        private set
    var workdir by mutableStateOf(Storage.get("cwd"))
        private set

    /** Whether this helm re-pins a Hermes conversation (`thread/model/set`): unknown until asked once. */
    private var repinSupported: Boolean? = null

    /**
     * Another route. A Hermes conversation moves to another Hermes model in place — the chat, its
     * draft and its scroll stay (a pick used to open a blank chat and wipe the half-typed message).
     * A route the thread cannot keep (another engine or Codex provider) opens a fresh chat, and only
     * then does the conversation change; a model the thread takes per turn changes nothing else.
     */
    fun pickModel(choice: ModelChoice?) {
        val previous = model
        val threadId = chat.threadId
        if (previous == choice) { adoptModel(choice); return }
        if (threadId != null && routeNeedsFreshThread(threadId, previous, choice) &&
            canRepinThread(threadId, choice) && repinSupported != false) {
            adoptModel(choice)
            repinThread(threadId, previous, choice)
            return
        }
        if (routeNeedsFreshThread(threadId, previous, choice)) leaveForRoute()
        adoptModel(choice)
    }

    private fun adoptModel(choice: ModelChoice?) {
        model = choice
        saveModel(choice)
        Storage.put(MODEL_CHOSEN_KEY, "yes")
    }

    /** The open thread cannot keep the new route: a fresh chat, so the conversation changes. */
    private fun leaveForRoute() {
        conversation += 1
        restoreJob?.cancel()
        restoreJob = null
        Storage.put("threadId", "")
        chat.resetTo(null, workdir)
    }

    private fun repinThread(threadId: String, previous: ModelChoice?, choice: ModelChoice?) {
        val epoch = conversation
        scope.launch {
            runCatching { client.setThreadModel(threadId, choice?.id?.takeIf { it != "hermes-agent" }) }
                .onSuccess { label ->
                    repinSupported = true
                    if (conversation == epoch && chat.threadId == threadId && label != null) chat.routeLabel = label
                }
                .onFailure { err ->
                    if (err is CancellationException) return@onFailure
                    if (conversation != epoch || chat.threadId != threadId) return@onFailure
                    if (isUnknownMethodFailure(err)) {
                        // An older helm keeps a Hermes route per thread: there the pick needs a fresh chat.
                        repinSupported = false
                        if (model == choice) leaveForRoute()
                    } else {
                        // The helm kept the old route; so does the picker.
                        if (model == choice) {
                            model = previous
                            saveModel(previous)
                        }
                        chat.notice = Notice(NoticeKind.Action, err.message ?: "Couldn't switch this conversation's model")
                    }
                }
        }
    }

    private fun saveModel(choice: ModelChoice?) {
        Storage.put(
            "model",
            choice?.let {
                buildJsonObject {
                    put("id", it.id)
                    put("label", it.label)
                    it.provider?.let { p -> put("provider", p) }
                    it.upstream?.let { u -> put("upstream", u) }
                }.toString()
            } ?: "",
        )
    }

    fun setMode(id: String) {
        modeId = id
        Storage.put("mode", id)
        // Claude threads switch live (set_permission_mode) — other engines
        // pick the mode up per-turn from the composer extras.
        val threadId = chat.threadId
        if (threadId?.startsWith("claude-") == true) {
            scope.launch {
                runCatching {
                    client.rpc("thread/setMode", buildJsonObject {
                        put("threadId", threadId)
                        put("mode", id)
                    })
                }
            }
        }
    }

    fun pickEffort(level: String) {
        effort = level
        Storage.put("effort", level)
    }

    fun pickWorkdir(dir: String?) {
        workdir = dir
        Storage.put("cwd", dir ?: "")
        chat.cwd = dir
        if (dir != null) {
            val recents = recentDirs().filter { it != dir }
            Storage.put("recentDirs", (listOf(dir) + recents).take(6).joinToString(" "))
        }
    }

    fun recentDirs(): List<String> =
        Storage.get("recentDirs")?.split(' ')?.filter { it.isNotBlank() } ?: emptyList()

    private fun loadModel(): ModelChoice? {
        val raw = Storage.get("model") ?: return null
        val obj = runCatching {
            online.luchik.helm.net.json.parseToJsonElement(raw) as? JsonObject
        }.getOrNull() ?: return null
        return ModelChoice(
            id = obj.str("id") ?: return null,
            label = obj.str("label") ?: return null,
            provider = obj.str("provider"),
            upstream = obj.str("upstream"),
        )
    }

    // ------------------------------------------------------------- event pump

    private var started = false
    private var pump: Job? = null
    private var terminalPoller: Job? = null
    private var renewal: Job? = null
    private var restoreJob: Job? = null
    /**
     * An explicit navigation (a notification tap, a drawer pick, a new chat) chose the thread, so
     * the start-up restore of the last-viewed one must not run: queued behind the deep-link
     * collector, it landed after a cold-start notification tap and replaced the tapped thread.
     */
    private var navigated = false
    private var everOpened = false
    /** A Resync came in on this connection: the Up that follows re-reads the open thread. */
    private var resyncPending = false

    /** Resolves once the operator's suggested model (if any) is adopted —
     *  a first send must not race it and fall onto broken native auth. */
    private val suggestedReady = CompletableDeferred<Unit>()
    private var suggestedModel: ModelChoice? = null

    /** The helm's hermes default as the catalogue last reported it — pinned after a retry, or the env default. */
    var hermesDefault by mutableStateOf<HermesDefault?>(null)
        private set

    /**
     * Let a fresh device adopt the operator's known-good default model instead
     * of tripping over broken native auth. A device whose operator picked a
     * model by hand keeps that pick — unless it is the bare hermes agent, which
     * follows the helm's hermes default. Runs at start and again each time the
     * helm announces a new default (`tiller/defaultModel`); the Hero header
     * reads `model`, so it follows without a restart.
     */
    private fun adoptSuggestedRoute(catalog: ModelCatalog) {
        // A failed fetch comes back empty: keep what the last good one said.
        catalog.hermesDefault?.let { hermesDefault = it }
        val suggested = catalog.suggested ?: return
        suggestedModel = suggested
        val adopted = when {
            Storage.get(MODEL_CHOSEN_KEY) == null -> suggested
            model?.id == "hermes-agent" && model?.provider == "hermes" -> suggested.takeIf { it.provider == "hermes" }
            else -> null
        } ?: return
        model = adopted
        // Persist the adoption (but not as a human choice) so the next
        // launch doesn't flash "default" while the catalogue loads.
        saveModel(adopted)
    }

    /** The helm re-pointed its default (a retry on an alternative completed): re-read and follow it. */
    private fun refreshDefaultRoute() {
        scope.launch { adoptSuggestedRoute(client.modelCatalog("routes")) }
    }

    /** Settings: drop the retry-pinned default so fresh threads fall back to the helm's env default. */
    fun resetHermesDefault() {
        scope.launch {
            runCatching { client.setHermesDefault(null) }
                .onSuccess { adoptSuggestedRoute(client.modelCatalog("routes")) }
                .onFailure { err -> chat.notice = Notice(NoticeKind.Action, err.message ?: "could not reset the default route") }
        }
    }

    fun start() {
        if (started) return
        started = true
        // The stream, the terminal poller and the renewal check follow the app's visibility. The
        // away service keeps the process alive in the background, and all three used to keep
        // running there — a full event stream and a 2.5 s poll nobody was looking at. A return
        // reconnects with Last-Event-ID and the Up handler re-reads what the gap may have hidden.
        scope.launch(Dispatchers.Main) {
            visibility.collect { visible ->
                if (visible) resumeLive() else pauseLive()
            }
        }
        // A client whose stream stays open while nobody looks (the desktop app) says whether the
        // owner is at it: the helm notifies a turn's end only while nobody watches. Phones leave it
        // null — their stream is open only in the foreground. A failed report (an older helm) is
        // harmless: the next connect carries the state too.
        scope.launch {
            online.luchik.helm.OwnerPresence.watching.collect { watching ->
                if (watching != null) runCatching { client.reportPresence(watching) }
            }
        }
        scope.launch { refreshThreads() }
        scope.launch { peers = client.listPeers() }
        scope.launch {
            // The small `routes` shape answers in one round trip; the picker
            // fetches the full list.
            adoptSuggestedRoute(client.modelCatalog("routes"))
            suggestedReady.complete(Unit)
        }
        scope.launch {
            client.pendingApprovals().forEach(::takeApproval)
            client.pendingClarifies().forEach(::takeClarify)
        }
        checkUpdates()
        checkAndroidAutoRecord()
        loadSkills()
        // Restore whatever this device was last looking at — unless a notification tap is waiting
        // to open its own thread, or a navigation already chose one (see `navigated`).
        val stored = Storage.get("threadId")?.takeIf { it.isNotBlank() }
        if (stored == null || navigated || DeepLink.pendingThread.value != null) restoringThread = false
        else restoreJob = scope.launch {
            try { if (!navigated) openThread(stored, restoring = true) } finally { restoringThread = false }
        }
    }

    private fun resumeLive() {
        paused = false
        reconnectAfterGrace()
        if (pump?.isActive != true) {
            val previous = pump
            pump = scope.launch(Dispatchers.Main) {
                // One collector at a time: the replay cursor lives on the client.
                previous?.cancelAndJoin()
                // The stream reads and parses on Default; status flips are handed
                // back to Main so every state write below stays on one thread.
                client.events { status -> scope.launch(Dispatchers.Main) { onStreamStatus(status) } }
                    .collect { event -> apply(event) }
            }
        }
        if (terminalPoller?.isActive != true) terminalPoller = scope.launch { pollLiveTerminal() }
        if (renewal?.isActive != true) renewal = scope.launch {
            while (true) {
                renewSessionIfDue()
                delay(SESSION_CHECK_MS)
            }
        }
    }

    private fun pauseLive() {
        paused = true
        reconnectGrace?.cancel()
        pump?.cancel()
        terminalPoller?.cancel()
        terminalPoller = null
        renewal?.cancel()
        renewal = null
        // Nothing is listening now. Saying so keeps a stale "Thinking · 4m" (or a false "may be
        // stuck") off the screen on return, until the stream is back and has re-read the thread.
        // Keep the last connection state during a routine background pause.
    }

    private val renewMutex = Mutex()

    /**
     * Roll the session bearer forward when it is due (C2), and adopt a newer one another path
     * (the background job) already stored. A refused bearer is the re-pair state; an older helm
     * without the route is left alone until tomorrow.
     */
    suspend fun renewSessionIfDue() = renewMutex.withLock {
        val stored = Storage.get("token")?.takeIf { it.startsWith("ts1.") }
        if (stored != null && stored != client.currentToken) client.adoptToken(stored)
        val now = nowMs()
        if (!sessionRenewalDue(client.currentToken, Storage.get(SESSION_RENEWED_AT_KEY)?.toLongOrNull(), now)) return@withLock
        when (val result = client.refreshSession()) {
            is online.luchik.helm.net.SessionRenewal.Renewed -> {
                // Pin the pairing identity to the credential it began with before replacing it.
                Pairing.id()
                Storage.put("token", result.token)
                client.adoptToken(result.token)
                Storage.put(SESSION_RENEWED_AT_KEY, now.toString())
            }
            online.luchik.helm.net.SessionRenewal.Unsupported -> Storage.put(SESSION_RENEWED_AT_KEY, now.toString())
            online.luchik.helm.net.SessionRenewal.Unauthorized -> conn = ConnState.AuthRequired
            // Offline or a helm mid-restart: the next return to the app or the hourly check retries.
            is online.luchik.helm.net.SessionRenewal.Failed -> Unit
        }
    }

    /**
     * Approvals and questions raised while the stream was down arrive only by fetch, and ones
     * settled elsewhere in the meantime must go. The helm's list is the truth for everything this
     * client held before asking; an event that lands during the fetch is newer than it and stays.
     * A failed fetch changes nothing.
     */
    private fun reconcileDecisions() {
        val heldApprovals = approvals.map { it.id }.toSet()
        val heldClarifies = clarifies.map { it.id }.toSet()
        // A `partial` list carries the laptop's last report, not a fresh one (the laptop missed the helm's
        // deadline): it is no proof that the laptop prompts held here were answered (owner audit 2026-10-24).
        scope.launch {
            runCatching { client.approvalList() }.onSuccess { list ->
                val pending = list.rows.mapNotNull { it.long("id") }.toSet()
                approvals.removeAll { it.id in heldApprovals && it.id !in pending && !(list.partial && isLaptopPrompt(it.id)) }
                list.rows.forEach(::takeApproval)
            }
        }
        scope.launch {
            runCatching { client.clarifyList() }.onSuccess { list ->
                val pending = list.rows.mapNotNull { it.long("id") }.toSet()
                clarifies.removeAll { it.id in heldClarifies && it.id !in pending && !(list.partial && isLaptopPrompt(it.id)) }
                list.rows.forEach(::takeClarify)
            }
        }
    }

    private fun takeApproval(params: JsonObject) {
        val id = params.long("id") ?: return
        val method = params.str("method") ?: return
        val approval = Approval(id, method, params["params"] as? JsonObject ?: JsonObject(emptyMap()))
        val held = approvals.indexOfFirst { it.id == id }
        if (held >= 0) {
            // A restarted helm (or a respawned engine) can hand a held card's id to another prompt:
            // the card shows the helm's version, so a tap never answers a prompt it does not show.
            if (approvals[held] != approval) {
                approvals[held] = approval
                // A failure reported for the prompt it replaced is not this one's.
                approvalErrors.remove(id)
                approvalNonce++
            }
            return
        }
        approvals.add(approval)
        approvalNonce++
    }

    /**
     * The assistant asked for a screen (`open_ui` on the gateway → `tiller/uiOpen`).
     *
     * The surface is validated again in the UI layer against the app's real set of
     * screens — the model's arguments are untrusted at every hop, and the music
     * surface starts a microphone, so an unrecognised name must fail closed.
     */
    private fun takeUiOpen(params: JsonObject) {
        val surface = params.str("surface")?.trim()?.lowercase() ?: return
        val action = params.str("action")?.trim()?.lowercase() ?: "open"
        DeepLink.requestUi(surface, action)
    }

    private fun takeClarify(params: JsonObject) {
        val clarify = parseClarify(params) ?: return
        val held = clarifies.indexOfFirst { it.id == clarify.id }
        if (held >= 0) {
            // Same rule as approvals: a reused id shows the question it now stands for.
            if (clarifies[held] != clarify) {
                clarifies[held] = clarify
                clarifyNonce++
            }
            return
        }
        clarifies.add(clarify)
        clarifyNonce++
    }

    /** Send the human's answer; the chip clears only when the helm accepts. */
    fun answerClarify(clarify: Clarify, answer: String, attachments: List<PendingAttachment> = emptyList(), onDone: (String?) -> Unit = {}) {
        val epoch = conversation
        if (attachments.any { it.path == null || it.error != null }) {
            onDone("Wait for uploads to finish; retry or remove failed photos.")
            return
        }
        scope.launch {
            runCatching { client.answerClarify(clarify.id, answer, attachments.mapNotNull { it.path }) }
                .onSuccess {
                    clarifies.removeAll { it.id == clarify.id }
                    if (conversation == epoch) attachments.forEach { removeAttachment(it.id) }
                    onDone(null)
                }
                .onFailure { err ->
                    onDone(err.message ?: "Answer failed. Try again.")
                }
        }
    }

    internal fun apply(event: HelmEvent) {
        when (event.method) {
            // Presence, pushed: the exact `/api/claude/sessions` envelope on registry/tmux changes.
            "tiller/sessions" -> applySessionsPush(event.params)
            "tiller/laptopStatus" -> {
                val before = laptopConnected
                laptopConnected = event.params.bool("connected")
                if (laptopConnected == false) sessionsStale = true
                if (laptopConnected == true && before == false) {
                    scope.launch { refreshPresence() }
                    val id = chat.threadId
                    val epoch = conversation
                    if (id != null && (id.startsWith("claude-laptop-") || id.startsWith("terminal-laptop-"))) scope.launch {
                        val activityBefore = chat.lastActivityAt
                        runCatching { client.resumeThread(id) }.onSuccess { thread ->
                            if (conversation == epoch && chat.threadId == id) {
                                // The run verdict before the merge: it keeps only a turn still running.
                                if (chat.lastActivityAt == activityBefore && thread != null) chat.reconcileRun(thread)
                                chat.hydrateOffMain(id, thread)
                            }
                        }
                    }
                }
            }
            "tiller/approvalRequested" -> takeApproval(event.params)
            "tiller/approvalResolved" -> {
                val id = event.params.long("id")
                approvals.removeAll { it.id == id }
                id?.let { approvalErrors.remove(it) }
            }
            // The assistant asked the app to open a screen. Session-level like
            // approvals: no thread owns it, and the Compose tree performs it.
            "tiller/uiOpen" -> takeUiOpen(event.params)
            "tiller/clarifyRequested" -> takeClarify(event.params)
            "tiller/clarifyResolved" -> {
                val id = event.params.long("id")
                clarifies.removeAll { it.id == id }
            }
            // Home activity is session-level, like approvals — no thread owns it.
            "tiller/home/events" -> home.applyEvents(event.params)
            // Device-level too: the helm pinned a new default route after a retry.
            "tiller/defaultModel" -> refreshDefaultRoute()
            else -> {
                val eventThreadId = event.params.str("threadId")
                    ?: (event.params["thread"] as? JsonObject)?.str("id")
                if (eventTargetsOpenThread(chat.threadId, eventThreadId)) {
                    chat.apply(event)
                    // The helm's transcript watch is feeding this read-only thread: (re)start the
                    // quiet timer instead of polling — one status check after 60 s of silence.
                    if (event.method.startsWith("item/") && chat.readOnly && chat.threadId?.startsWith("claude-") == true) {
                        armLivenessCheck()
                    }
                }
            }
        }
    }

    /**
     * `tiller/sessions` → the same rows `listClaudeSessions()` would return, without the
     * round trip. Replaces the list atomically and retires any stale fetch error; a poll
     * already in flight is told (via `sessionsPushSeq`) to keep its hands off.
     */
    private fun applySessionsPush(params: JsonObject) {
        if (!AppPreferences.showLaptopSessions) return
        val rows = try {
            online.luchik.helm.net.parseClaudeSessions(params, "tiller/sessions")
        } catch (err: Exception) {
            println("[tiller] tiller/sessions push ignored: ${err::class.simpleName}: ${err.message?.lineSequence()?.first()?.take(160)}")
            return
        }
        applyLaptopState(params)
        sessions = rows
        sessionsError = null
        sessionsUpdatedAt = nowMs()
        sessionsSource = SessionsSource.Push
        sessionsPushSeq += 1
    }

    private fun applyLaptopState(envelope: JsonObject) {
        val desktop = envelope["desktop"] as? JsonObject
        sessionsStale = desktop?.bool("stale") ?: false
        desktop?.bool("laptopConnected")?.let { laptopConnected = it }
        sessionsListedAt = desktop?.long("listedAt") ?: nowMs()
    }

    // ------------------------------------------------------- live activity

    private var livenessJob: Job? = null
    /** Test seam for [LIVE_ACTIVITY_QUIET_MS]. */
    internal var livenessQuietMs = LIVE_ACTIVITY_QUIET_MS

    /**
     * A read-only `claude-*` thread with no `item/started|completed` event for [livenessQuietMs]: ask
     * `thread/status` once whether the terminal still holds it (readOnly/terminal heal).
     * Re-armed by every event and by opening the thread — never a periodic poll.
     */
    private fun armLivenessCheck() {
        val threadId = chat.threadId ?: return
        val epoch = conversation
        livenessJob?.cancel()
        livenessJob = scope.launch {
            delay(livenessQuietMs)
            if (chat.threadId != threadId || conversation != epoch || !chat.readOnly) return@launch
            runCatching { client.threadStatus(threadId) }.onSuccess { status ->
                if (chat.threadId == threadId && conversation == epoch) {
                    chat.applyStatus(status)
                    chat.reconcileRun(status)
                }
            }
        }
    }

    private fun onStreamStatus(status: StreamStatus) {
        // A refused session stays refused until the operator pairs again; a late flip from a
        // stream that was still winding down must not paper over it.
        if (conn == ConnState.AuthRequired) return
        when (status) {
            is StreamStatus.Up -> {
                reconnectGrace?.cancel()
                connectionTroubleVisible = false
                if (everOpened) {
                    val id = chat.threadId
                    val epoch = conversation
                    // A gap the helm replayed in full is already in the store; re-reading it
                    // anyway is what showed every Hermes exchange twice after a foreground.
                    val reread = resyncPending
                    if (id != null && reread) scope.launch {
                        val activityBefore = chat.lastActivityAt
                        runCatching { client.resumeThread(id) }.onSuccess { thread ->
                            if (conversation == epoch && thread != null) {
                                // The run verdict before the merge, which keeps only the turn still running:
                                // a turn that ended while the stream was down kept its user row as "current"
                                // and appended it after the reply. Never let an older snapshot overwrite
                                // newer live events.
                                if (chat.lastActivityAt == activityBefore) chat.reconcileRun(thread)
                                chat.hydrateOffMain(id, thread)
                            }
                        }
                    }
                    reconcileDecisions()
                }
                everOpened = true
                resyncPending = false
                conn = ConnState.Online
                // Silence while the stream was down is not the model's; the quiet clock restarts.
                chat.markObserved()
            }
            // The helm restarted (or the gap outran its replay window): events were lost, not
            // delayed. The open thread is re-read on the Up that follows; the lists now.
            is StreamStatus.Resync -> {
                resyncPending = true
                scope.launch { refreshThreads() }
            }
            is StreamStatus.Down -> if (!paused) reconnectAfterGrace()
            is StreamStatus.Unauthorized -> confirmAuth()
        }
    }

    // ---------------------------------------------------------- live terminal

    /**
     * Laptop terminal threads have no SSE of their own. Poll the cheap
     * `thread/status` and re-pull the (multi-MB) transcript only when its
     * change marker moves — not the unconditional 2.5 s full re-hydrate that
     * kept parsing a 7.8 MB resume on the phone forever. Failures back off
     * 2.5 → 5 → 10 → 30 s and reset on the first good poll.
     */
    private suspend fun pollLiveTerminal() {
        var polledId: String? = null
        var marker: String? = null
        var lastResumeAt = 0L
        var wait = TERMINAL_POLL_MS
        while (true) {
            delay(wait)
            val id = chat.threadId
            if (!AppPreferences.showLaptopSessions || id?.startsWith("terminal-") != true || chat.hydrating) {
                wait = TERMINAL_POLL_MS
                continue
            }
            if (id != polledId) {
                polledId = id
                marker = null
                lastResumeAt = 0L
            }
            val epoch = conversation
            try {
                val status = client.threadStatus(id)
                val next = terminalChangeMarker(status)
                val now = nowMs()
                val changed = if (next != null) next != marker else now - lastResumeAt >= TERMINAL_RESUME_FALLBACK_MS
                if (changed) {
                    val thread = client.resumeThread(id)
                    if (conversation == epoch && chat.threadId == id) {
                        chat.hydrateOffMain(id, thread)
                        marker = thread?.let(::terminalChangeMarker) ?: next
                        lastResumeAt = now
                    }
                }
                wait = TERMINAL_POLL_MS
                if (conversation == epoch && chat.threadId == id && chat.notice?.message ==
                    "Live transcript unavailable. Showing the last received conversation; retrying.") {
                    chat.notice = null
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                wait = (wait * 2).coerceAtMost(TERMINAL_POLL_MAX_MS)
                if (conversation == epoch && chat.threadId == id) {
                    chat.notice = Notice(NoticeKind.Connection,
                        "Live transcript unavailable. Showing the last received conversation; retrying.")
                }
            }
        }
    }

    // ---------------------------------------------------------------- threads

    private var presenceLoading = false
    suspend fun refreshPresence() {
        if (presenceLoading || !AppPreferences.showLaptopSessions) return
        presenceLoading = true
        val pushSeqBefore = sessionsPushSeq
        try {
            val envelope = withTimeout(20_000) { client.claudeSessionsEnvelope() }
            val rows = online.luchik.helm.net.parseClaudeSessions(envelope, "GET /api/claude/sessions")
            if (AppPreferences.showLaptopSessions && sessionsPushSeq == pushSeqBefore) {
                sessions = rows
                applyLaptopState(envelope)
                sessionsUpdatedAt = nowMs()
                sessionsSource = SessionsSource.Poll
                sessionsError = null
            }
        } catch (_: TimeoutCancellationException) {
            sessionsStale = true
            sessionsError = "Laptop is unreachable. Showing the last known list."
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            sessionsStale = true
            sessionsError = error.message ?: "Laptop is unreachable. Showing the last known list."
        } finally { presenceLoading = false }
    }

    /** The Live drawer's "+": spawn a fresh interactive agent (claude/codex)
     * on the laptop helm, then refresh so the new row appears. */
    suspend fun spawnAgent(engine: String) {
        client.spawnAgentSession(engine)
        refreshPresence()
    }

    suspend fun refreshThreads() {
        if (threadsLoading) return
        threadsLoading = true
        threadsError = null
        val requestedVisibility = AppPreferences.showLaptopSessions
        try {
            coroutineScope {
                launch { refreshPresence() }
                try {
                    val visibility = AppPreferences.showLaptopSessions
                    val listing = withTimeout(20_000) { client.listThreadPage() }
                    if (visibility == AppPreferences.showLaptopSessions) {
                        val previous = firstPageThreads
                        firstPageThreads = listing.rows
                        // Paged in already: keep those rows (and any a new chat pushed off the
                        // first page) and read on from where the owner stopped.
                        if (pagedOlder) olderThreads = olderAfterRefresh(previous, olderThreads, listing.rows)
                        else hermesCursor = listing.hermesCursor
                        threads = mergeThreadPages(listing.rows, olderThreads)
                    }
                } catch (_: TimeoutCancellationException) {
                    threadsError = "Conversation history took too long to load. Try again."
                } catch (err: CancellationException) {
                    throw err
                } catch (_: Exception) {
                    threadsError = "Couldn't load conversations. Check your connection and retry."
                } finally {
                    threadsLoaded = true
                }
            }
        } finally {
            threadsLoading = false
        }
        if (requestedVisibility != AppPreferences.showLaptopSessions) refreshThreads()
    }

    /**
     * The next page of older Hermes conversations. The drawer only ever held the newest 40, and
     * the scheduler's runs took a third of those: a week later real chats were out of reach.
     */
    suspend fun loadOlderThreads() {
        val cursor = hermesCursor ?: return
        if (olderThreadsLoading) return
        olderThreadsLoading = true
        olderThreadsError = null
        try {
            val page = withTimeout(20_000) { client.listHermesThreads(cursor) }
            pagedOlder = true
            olderThreads = mergeThreadPages(olderThreads, page.rows)
            hermesCursor = page.hermesCursor
        } catch (_: TimeoutCancellationException) {
            olderThreadsError = "Older conversations took too long to load. Try again."
        } catch (err: CancellationException) {
            throw err
        } catch (_: Exception) {
            olderThreadsError = "Couldn't load older conversations. Check your connection and retry."
        } finally {
            olderThreadsLoading = false
        }
    }

    suspend fun openThread(id: String, restoring: Boolean = false) {
        if (!restoring) {
            // This navigation owns the screen now: a start-up restore still queued or loading
            // would otherwise land after it and put the previously viewed thread back.
            navigated = true
            restoreJob?.cancel()
            restoreJob = null
            restoringThread = false
        }
        if (!AppPreferences.showLaptopSessions && (id.startsWith("terminal-") || sessions.any { it.id == id })) {
            newThread()
            return
        }
        Storage.put("threadId", id)
        if (!restoring) conversation += 1
        clearAttachments()
        livenessJob?.cancel()
        chat.resetTo(id, chat.cwd, keepUsage = false)
        chat.hydrating = true
        val epoch = conversation
        try {
            // `thread/resume` may legitimately answer without `result.thread` (an empty or
            // just-created thread): that is a null transcript, not a timeout. Only the 30 s
            // deadline itself reads as "timed out" (AUDIT-2026-09-20, Low/Compose).
            val thread = try {
                withTimeout(30_000) { resumeWithRetry(id, epoch) }
            } catch (_: TimeoutCancellationException) {
                throw IllegalStateException("Conversation loading timed out. Select it again to retry.")
            }
            if (conversation != epoch || chat.threadId != id) return
            chat.hydrateOffMain(id, thread)
            if (conversation != epoch || chat.threadId != id) return
            if (chat.threadId == id && chat.lastActivityAt == null && thread != null) chat.reconcileRun(thread)
            if (!AppPreferences.showLaptopSessions && chat.readOnly) { newThread(); return }
            // A terminal-owned Claude thread: confirm liveness once if its watch stays silent.
            if (chat.readOnly && id.startsWith("claude-")) armLivenessCheck()
            // The thread carries its own working directory — adopt it so the
            // next turn runs where the thread lives.
            if (chat.threadId == id) {
                thread?.str("cwd")?.let { dir ->
                    workdir = dir
                    Storage.put("cwd", dir)
                }
            }
        } catch (err: CancellationException) {
            // collectLatest cancels a focus-follow load when focus moves.
            // This is navigation, never an agent failure or notification.
            if (conversation == epoch && chat.threadId == id) chat.hydrating = false
            throw err
        } catch (err: Throwable) {
            if (conversation == epoch && chat.threadId == id) {
                chat.hydrating = false
                chat.notice = Notice(NoticeKind.Loading, err.message ?: "resume failed")
            }
        }
    }

    /**
     * `thread/resume` with retries. The helm restarts on every autodeploy, and
     * a request caught mid-restart fails with a reset or a refused connection
     * — the thread is fine, the transport was not (2026-09-19: the desktop sat
     * on "Opening thread…" through one). Retry a few times while this thread
     * is still the one on screen; auth and explicit refusals are final.
     */
    private suspend fun resumeWithRetry(id: String, epoch: Int): JsonObject? {
        var wait = 1_200L
        var attempt = 0
        while (true) {
            try {
                return client.resumeThread(id)
            } catch (err: Throwable) {
                if (err is CancellationException) throw err
                attempt += 1
                if (attempt >= RESUME_ATTEMPTS || !isTransientResumeFailure(err)) throw err
                if (chat.threadId != id || conversation != epoch) throw err
                delay(wait)
                wait = (wait * 2).coerceAtMost(6_000L)
            }
        }
    }

    fun newThread() {
        // A restore launched during startup may still be waiting on I/O. Once
        // the operator asks for a fresh chat it no longer owns navigation.
        navigated = true
        restoreJob?.cancel()
        restoreJob = null
        restoringThread = false
        livenessJob?.cancel()
        Storage.put("threadId", "")
        // Owner's law: a new thread opens on the operator's default gateway
        // (hermes) — codex/claude are for driving existing coding sessions.
        // A stale per-device model pick otherwise routes fresh threads into
        // whatever engine was last chosen, including broken native auth.
        suggestedModel?.takeIf { Storage.get(MODEL_CHOSEN_KEY) == null }?.let {
            model = it
            saveModel(it)
        }
        conversation += 1
        clearAttachments()
        chat.resetTo(null, workdir)
    }

    /** Start a thread lazily, so an idle app never spawns an engine session. */
    private val threadStartMutex = Mutex()

    private suspend fun ensureThread(): String {
        return threadStartMutex.withLock {
            chat.threadId?.let { return@withLock it }
            val epoch = conversation
            val mode = modeById(modeId)
            val choice = model
            val started = (if (choice?.provider == "hermes") {
                client.startThread(buildJsonObject {
                    put("engine", "hermes")
                    if (choice.id != "hermes-agent") put("model", choice.id)
                })
            } else if (choice?.provider == "claude") {
                client.startThread(buildJsonObject {
                    put("engine", "claude")
                    put("engineMode", modeId)
                    workdir?.let { put("cwd", it) }
                })
            } else {
                client.startThread(buildJsonObject {
                    choice?.let { put("model", it.id) }
                    choice?.provider?.let { put("modelProvider", it) }
                    workdir?.let { put("cwd", it) }
                    put("approvalPolicy", mode.approvalPolicy)
                    put("sandbox", mode.sandbox)
                })
            }) ?: throw IllegalStateException("The engine did not return a thread id.")
            val (id, cwd, routeLabel) = started
            // The operator moved on while the engine was starting: that reply
            // must not snap the screen back to the abandoned thread.
            if (conversation != epoch) throw IllegalStateException("Thread navigation changed before the engine started.")
            Storage.put("threadId", id)
            chat.threadId = id
            // The helm names the route it actually started (e.g. "Hermes · model");
            // a bare "Codex" placeholder here read as "waiting for Codex".
            chat.routeLabel = routeLabel ?: choice?.label ?: (if (id.startsWith("hermes-")) "Hermes" else if (id.startsWith("claude-")) "Claude" else "Codex")
            cwd?.let { chat.cwd = it }
            id
        }
    }

    // ------------------------------------------------------------------ turns

    private fun textInput(text: String): JsonArray = buildJsonArray {
        add(buildJsonObject {
            put("type", "text")
            put("text", text)
            put("text_elements", buildJsonArray {})
        })
    }

    private var clientSeq = 0

    private fun freshClientId(): String {
        clientSeq += 1
        return "m$clientSeq-${nowMs()}"
    }

    private val sendRetry = SendRetry({ Storage.get("sendRetry.v1") }, { Storage.put("sendRetry.v1", it) })

    fun send(
        text: String,
        onAccepted: () -> Unit = {},
        onError: (String) -> Unit = {},
        /** Explicit per-turn model (a retry alternative); the helm pins the thread to it. */
        model: String? = null,
        /**
         * A failed message this send replaces: its bubble and the failed turn's
         * leftovers go in the same snapshot the fresh echo lands in, so the
         * transcript never shows two copies — and keeps the old bubble (with its
         * tap-to-retry) if the send is refused before it echoes.
         */
        replacing: ItemState? = null,
    ) {
        val trimmed = text.trim()
        val attachments = pendingAttachments.toList()
        if (trimmed.isEmpty() && attachments.isEmpty()) return
        fun reject(message: String) {
            chat.notice = Notice(NoticeKind.Attachment, message)
            onError(message)
        }
        if (attachmentSending) return
        if (attachments.any { it.path == null && it.error != null }) {
            reject("An upload failed. Retry or remove it, then send.")
            return
        }
        // Tapped before the files landed (or mid-run, where a turn cannot take
        // files): hold the message and send it the moment that clears.
        if (attachments.any { it.path == null } || (attachments.isNotEmpty() && chat.running && !chat.readOnly)) {
            heldSend = HeldSend(trimmed, onAccepted, onError, model, replacing, conversation)
            chat.notice = Notice(NoticeKind.Attachment,
                if (attachments.any { it.path == null }) "Sending as soon as the upload finishes." else "Sending when this run finishes.")
            return
        }
        if (chat.readOnly) {
            val threadId = chat.threadId ?: return
            // A validated terminal can receive the real user turn now — text and attached files
            // (the helm pastes "Attached image …: /path" lines the TUI can open; owner 2026-09-20).
            // Queue only when there is genuinely no addressable terminal.
            if (chat.terminal?.available == true) {
                sendToTerminalNow(trimmed, replacing, attachments, onAccepted)
                return
            }
            if (attachments.isNotEmpty()) {
                reject("The session's terminal is away; attachments need a live terminal.")
                return
            }
            val clientId = freshClientId()
            scope.launch {
                runCatching { client.queueTurn(threadId, clientId, trimmed) }
                    .onSuccess {
                        if (chat.threadId == threadId) {
                            // A failed terminal write retried while the terminal is away: it
                            // now lives in the queue strip, so its failed bubble goes.
                            replacing?.let(chat::dropFailedTurn)
                            onAccepted()
                            refreshThreadStatus(threadId)
                        }
                    }
                    .onFailure { err ->
                        if (chat.threadId == threadId) {
                            chat.notice = Notice(NoticeKind.Error, err.message ?: "queue failed")
                            onError(err.message ?: "queue failed")
                        }
                    }
            }
            return
        }
        attachmentSending = true
        if (online.luchik.helm.VoicePresentation.state.value.active) {
            // Either driver may be the live one; each is a no-op when it is not.
            online.luchik.helm.RealtimeVoice.end()
            online.luchik.helm.voice.VoiceSocketCall.end()
            online.luchik.helm.VoicePresentation.end("Voice ended for your typed message. Reply continues in chat.")
        }
        val clientId = freshClientId()
        val parts = buildJsonArray {
            if (trimmed.isNotEmpty()) {
                add(buildJsonObject {
                    put("type", "text")
                    put("text", trimmed)
                    put("text_elements", buildJsonArray {})
                })
            }
            attachments.forEach { add(attachmentInput(it)) }
        }
        // Do not leave a phantom attachment bubble when the server rejects the send.
        chat.running = true
        if (chat.turnStartedAt == null) chat.turnStartedAt = nowMs()
        // "Sending…" until the engine answers; the quiet clock starts now, not at the last turn.
        chat.awaitingTurn = true
        chat.progressAt = chat.clock()
        chat.stall = null
        chat.stopRequestedAt = null
        chat.notice = null
        val epoch = conversation
        // Paint the text receipt before discovery/thread creation can suspend.
        // Keep the composer draft until acknowledgement for process-death recovery.
        val earlyEcho = if (attachments.isEmpty()) ItemState("local-$clientId", "userMessage", buildJsonObject {
            put("content", parts); put("clientId", clientId)
        }).also {
            it.text = trimmed
            replacing?.let(chat::dropFailedTurn)
            chat.pushLocal(it)
            chat.jumpToLatest++
        } else null

        scope.launch {
            // Only a threadless first send needs suggested-model adoption.
            // Explicitly routed/existing threads already know their engine.
            if (user@example.invalid == null && chat.threadId == null) {
                // The helm routes a threadless, model-less start to hermes anyway;
                // this only shortens the window where the label could be wrong.
                withTimeoutOrNull(2_500) { suggestedReady.await() }
            }
            runCatching {
                val threadId = ensureThread()
                val retryId = sendRetry.id("${client.baseUrl}:$threadId:$trimmed:${attachments.map { it.path }}", { clientId })
                if (conversation == epoch && attachments.isEmpty()) {
                    // A lost-ack retry reuses its prior wire id. Remove only the
                    // provisional echo, then let the existing dedup path decide.
                    if (earlyEcho != null && retryId != clientId) chat.items.remove(earlyEcho)
                    if (chat.items.none { it.raw?.str("clientId") == retryId || it.id == "local-$retryId" }) {
                        chat.pushLocal(ItemState("local-$retryId", "userMessage", buildJsonObject {
                            put("content", parts); put("clientId", retryId)
                        }).also { it.text = trimmed })
                        chat.jumpToLatest++
                    }
                }
                val mode = modeById(modeId)
                val choice = user@example.invalid
                val extras = if (threadId.startsWith("claude-") || threadId.startsWith("hermes-")) buildJsonObject {
                    online.luchik.helm.AutomationPlatform.deviceId()?.let { put("automationDeviceId", it) }
                    // A retry alternative rides along even on engine threads.
                    model?.let { put("model", it) }
                } else buildJsonObject {
                    // User-picked effort — codex's global config may pin one the
                    // proxy upstream rejects, so a value is always sent.
                    put("effort", effort)
                    // Per-turn overrides: mode/model/cwd apply from this message.
                    put("approvalPolicy", mode.approvalPolicy)
                    put("sandboxPolicy", mode.sandboxPolicy)
                    workdir?.let { put("cwd", it) }
                    // An explicit retry model outranks the picker's choice.
                    (model ?: choice?.id)?.let { put("model", it) }
                }
                client.startTurn(threadId, retryId, parts, extras)
                sendRetry.accepted(retryId)
                if (attachments.isNotEmpty() && chat.threadId == threadId) {
                    replacing?.let(chat::dropFailedTurn)
                    if (chat.items.none { it.raw?.str("clientId") == retryId }) {
                        chat.pushLocal(ItemState("local-$retryId", "userMessage", buildJsonObject {
                            put("content", parts); put("clientId", retryId)
                        }).also { it.text = trimmed })
                        chat.jumpToLatest++
                    }
                }
                attachments.forEach { removeAttachment(it.id) }
                // The turn is the helm's now: the composer opens for the next message or a steer.
                // Waiting for the drawer refresh below held it shut — silently — for the seconds
                // a laptop-bound session listing can take.
                attachmentSending = false
                if (conversation == epoch) onAccepted()
                scope.launch { refreshThreads() }
            }.onFailure { err ->
                // A send that fails after the operator switched threads must not
                // dump its error and reset the run state onto the new one.
                if (conversation == epoch) {
                    chat.running = false
                    chat.turnStartedAt = null
                    chat.activeItemId = null
                    chat.awaitingTurn = false
                    chat.notice = Notice(NoticeKind.Error, err.message ?: "send failed")
                }
                if (conversation == epoch) onError(err.message ?: "send failed")
            }
            attachmentSending = false
        }
    }

    /**
     * "Resend now" and a failed bubble's tap. A message whose delivery failed is
     * replaced — one bubble per message, on the thread's current route. A
     * message that was answered is a genuine repeat and keeps both bubbles.
     */
    fun resend(item: ItemState) {
        val text = item.text.ifEmpty { contentText(item.raw) }
        if (text.isBlank()) return
        send(text, replacing = item.takeIf { chat.deliveryStage(it) == DeliveryStage.Failed })
    }

    /** Inject guidance into the running turn without stopping it. */
    internal var steerWaitMs = 8_000L
    private var steerPending = false
    fun steer(text: String, onAccepted: () -> Unit = {}) {
        val trimmed = text.trim()
        val initialThreadId = chat.threadId
        if (trimmed.isEmpty() || steerPending) return
        val epoch = conversation
        steerPending = true
        scope.launch {
            try {
                val turnId = withTimeoutOrNull(steerWaitMs) {
                    while (chat.activeTurnId == null && conversation == epoch && (initialThreadId == null || chat.threadId == initialThreadId) && chat.running) delay(50)
                    chat.activeTurnId.takeIf { conversation == epoch && (initialThreadId == null || chat.threadId == initialThreadId) }
                }
                if (conversation != epoch || (initialThreadId != null && chat.threadId != initialThreadId)) return@launch
                val threadId = chat.threadId
                if (turnId == null || threadId == null) {
                    chat.notice = Notice(NoticeKind.NotSteerable, "The turn has not started yet. Your draft is saved; try again shortly.")
                    return@launch
                }
                val clientId = freshClientId()
                val local = ItemState("local-$clientId", "userMessage", null)
                local.text = trimmed
                local.steered = true
                local.steerDelivery = "sending"
                chat.pushLocal(local)
                chat.jumpToLatest++
                try {
                    client.steerTurn(threadId, turnId, clientId, textInput(trimmed))
                    local.steerDelivery = "accepted"
                    if (conversation == epoch && chat.threadId == threadId) onAccepted()
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (error: Exception) {
                    local.steerDelivery = "failed"
                    if (conversation == epoch) chat.notice = Notice(NoticeKind.NotSteerable, error.message ?: "Steer failed. Your draft is saved.")
                }
            } finally { steerPending = false }
        }
    }

    fun interrupt() {
        val threadId = chat.threadId ?: return
        // "Stopping…" until the turn settles; after STOP_CONFIRM_MS the line admits it could not
        // confirm and offers Mark stopped.
        if (chat.running && chat.stopRequestedAt == null) chat.stopRequestedAt = chat.clock()
        scope.launch {
            runCatching { client.interrupt(threadId) }
            // the turn may already have finished — completed event settles it
        }
    }

    /** The stop was never confirmed: the operator calls the run over on this client. */
    fun markStopped() {
        if (!chat.running) return
        chat.settleLocally("interrupted")
    }

    /**
     * "Retry" on a turn gone quiet: ask the engine to stop it, then replay its message on this
     * thread. The stuck turn is abandoned (its late completion cannot end the new run) and its
     * bubble is replaced, so the transcript keeps one bubble per message.
     */
    fun retryStuckTurn() {
        val threadId = chat.threadId ?: return
        if (!chat.running) return
        val turnId = chat.activeTurnId
        val asked = chat.items.lastOrNull {
            it.type == "userMessage" && !it.steered && (it.turnId == null || turnId == null || it.turnId == turnId)
        }
        val text = asked?.let(::bubbleTextOf)?.takeIf { it.isNotBlank() } ?: chat.retryText(turnId) ?: return
        val epoch = conversation
        chat.settleLocally("failed")
        scope.launch {
            // Best effort: a hung engine may not answer, and the new turn is the point.
            runCatching { client.interrupt(threadId) }
            if (conversation == epoch && chat.threadId == threadId) send(text, replacing = asked)
        }
    }

    fun cancelQueued(queueId: String) {
        val threadId = chat.threadId ?: return
        scope.launch {
            runCatching { client.cancelQueued(threadId, queueId) }
                .onFailure { err ->
                    if (chat.threadId == threadId) {
                        chat.notice = Notice(NoticeKind.Action, err.message ?: "cancel failed")
                    }
                }
            // Whatever just happened (cancelled, already delivered, missed SSE
            // frames) — pull ground truth so the composer never stays stuck.
            refreshThreadStatus(threadId)
        }
    }

    /** Heal watching/queued state from the helm directly. */
    suspend fun refreshThreadStatus(threadId: String) {
        if (!threadId.startsWith("claude-") || chat.threadId != threadId) return
        runCatching {
            val status = client.threadStatus(threadId)
            // The request may have outlived a switch/new-thread reset.
            if (chat.threadId == threadId) chat.applyStatus(status)
        }
    }

    /**
     * Explicitly inject a real user turn into a validated tmux TUI. The row is
     * shown at once (`local-<clientId>`, "sending…"), the helm is told the
     * clientId so its immediate `terminalInjected` echo and the later transcript
     * row fold into that same row, and a refused RPC leaves the bubble marked
     * failed with the error in the notice — tap to retry, never lost.
     */
    fun sendToTerminalNow(
        text: String,
        replacing: ItemState? = null,
        /** Uploaded files to paste along as path lines; images also show as thumbnails on the echo row. */
        attachments: List<PendingAttachment> = emptyList(),
        // Last, so `sendToTerminalNow(text) { … }` keeps binding the trailing lambda here.
        onSent: () -> Unit = {},
    ) {
        val threadId = chat.threadId ?: return
        val trimmed = text.trim()
        val files = attachments.filter { it.path != null }
        if (trimmed.isEmpty() && files.isEmpty()) return
        val clientId = freshClientId()
        replacing?.let(chat::dropFailedTurn)
        val parts = files.map(::terminalAttachmentInput)
        val local = chat.pushTerminalEcho(clientId, trimmed, attachments = parts)
        chat.jumpToLatest++
        chat.notice = null
        if (files.isNotEmpty()) attachmentSending = true
        scope.launch {
            try {
                runCatching { client.sendToTerminal(threadId, trimmed, clientId, parts) }
                    .onSuccess {
                        // The echo may already have flipped it to delivered; never roll that back.
                        if (local.terminalDelivery == "sending") local.terminalDelivery = "sent"
                        files.forEach { removeAttachment(it.id) }
                        if (chat.threadId == threadId) onSent()
                    }
                    .onFailure { err ->
                        if (err is CancellationException) throw err
                        if (local.terminalDelivery != "delivered") local.terminalDelivery = "failed"
                        if (chat.threadId == threadId) {
                            chat.notice = Notice(NoticeKind.Error, err.message ?: "terminal send failed")
                        }
                    }
            } finally {
                if (files.isNotEmpty()) attachmentSending = false
            }
        }
    }

    /** Test seam for [TERMINAL_STEER_SETTLE_MS]. */
    internal var terminalSteerSettleMs = TERMINAL_STEER_SETTLE_MS

    /**
     * Stop the terminal's running turn (the TUI's Escape), then land the text
     * as the next real user turn — steer for sessions a terminal holds live.
     * One `turn/terminal-steer` round trip on a 2026-09-20+ helm (it waits for
     * the prompt itself); an older helm answers unknown-method and gets the
     * client-side interrupt → settle → send sequence. The bubble is the same
     * slim SteeredBubble the engine steer shows: sending → accepted / failed.
     */
    fun interruptAndSteer(text: String, onSent: () -> Unit = {}) {
        val threadId = chat.threadId ?: return
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        val clientId = freshClientId()
        val local = chat.pushTerminalEcho(clientId, trimmed, steered = true)
        chat.jumpToLatest++
        scope.launch {
            try {
                try {
                    client.steerTerminal(threadId, trimmed, clientId)
                } catch (err: Throwable) {
                    if (err is CancellationException || !isUnknownMethodFailure(err)) throw err
                    // Old helm: it has no combined verb, only the two halves.
                    client.rpc("turn/terminal-interrupt", buildJsonObject { put("threadId", threadId) })
                    delay(terminalSteerSettleMs) // let the TUI settle at its prompt
                    client.sendToTerminal(threadId, trimmed, clientId)
                }
                if (local.steerDelivery == "sending") local.steerDelivery = "accepted"
                if (local.terminalDelivery == "sending") local.terminalDelivery = "sent"
                if (chat.threadId == threadId) onSent()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (err: Throwable) {
                if (local.terminalDelivery != "delivered") {
                    local.steerDelivery = "failed"
                    local.terminalDelivery = "failed"
                }
                if (chat.threadId == threadId) {
                    chat.notice = Notice(NoticeKind.NotSteerable, err.message ?: "steer failed")
                }
            }
        }
    }

    /** Move a validated direct PTY into the managed streaming engine. The
     * server binds the action to pid + /proc start time and never SIGKILLs. */
    fun takeOverClaude() {
        val threadId = chat.threadId ?: return
        val lease = chat.terminal?.takeover ?: return
        scope.launch {
            runCatching {
                client.rpc("thread/takeover", buildJsonObject {
                    put("threadId", threadId)
                    put("pid", lease.pid)
                    put("procStart", lease.procStart)
                })
                if (chat.threadId == threadId) openThread(threadId)
            }.onFailure { err ->
                if (chat.threadId == threadId) {
                    chat.notice = Notice(NoticeKind.Action, err.message ?: "takeover failed")
                }
            }
        }
    }

    /**
     * Send a verdict; the card clears only when the helm takes it (the way [answerClarify] keeps
     * its chip). A helm that no longer holds the prompt (decided elsewhere, its run ended) clears it
     * too. Any other failure leaves the run blocked: the card stays, says why, and its buttons retry.
     */
    fun decide(approval: Approval, verdict: Verdict) {
        if (approval.id in decidingApprovals) return
        if (approvals.none { it.id == approval.id }) return
        decidingApprovals[approval.id] = verdict
        approvalErrors.remove(approval.id)
        scope.launch {
            try {
                client.decide(approval.id, decisionFor(approval.method, verdict))
                approvals.removeAll { it.id == approval.id }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (err: Exception) {
                if (isGoneDecision(err)) {
                    approvals.removeAll { it.id == approval.id }
                } else if (approvals.any { it.id == approval.id }) {
                    approvalErrors[approval.id] = err.message?.takeIf { it.isNotBlank() }
                        ?.let { "Your decision did not reach the helm: $it" }
                        ?: "Your decision did not reach the helm. Try again."
                }
            } finally {
                decidingApprovals.remove(approval.id)
            }
        }
    }

    /** Branch the thread at (through) an item's turn. */
    fun forkFrom(item: ItemState, onDone: () -> Unit = {}) {
        val threadId = chat.threadId ?: return
        val epoch = conversation
        scope.launch {
            runCatching {
                val choice = model
                val forked = client.forkThread(threadId, item.turnId, buildJsonObject {
                    choice?.let { put("model", it.id) }
                    choice?.provider?.let { put("modelProvider", it) }
                    workdir?.let { put("cwd", it) }
                })
                // A fork that answers after the operator moved on stays in the
                // list; it must not yank the screen off the conversation they chose.
                if (forked != null && conversation == epoch) {
                    openThread(forked)
                    refreshThreads()
                }
            }.onFailure { err ->
                if (conversation == epoch) chat.notice = Notice(NoticeKind.Action, err.message ?: "fork failed")
            }
            onDone()
        }
    }

    fun rename(threadId: String, name: String) {
        scope.launch {
            // A paged-in row is not re-read by the refresh: it takes the name here.
            runCatching { client.renameThread(threadId, name) }
                .onSuccess { olderThreads = olderThreads.map { if (it.id == threadId) it.copy(title = name) else it } }
            refreshThreads()
        }
    }

    fun archive(threadId: String) {
        scope.launch {
            runCatching { client.archiveThread(threadId) }
                .onSuccess { olderThreads = olderThreads.filter { it.id != threadId } }
            if (chat.threadId == threadId) newThread()
            refreshThreads()
        }
    }

    fun dismissNotice() {
        chat.notice = null
    }

    /**
     * Replay the failed turn's text on this same thread through a model that
     * answered a live ping just now; the helm pins the thread to it from here.
     */
    fun retryWith(alt: ModelAlternative) {
        val retryTurnId = chat.notice?.retryTurnId
        // The failed bubble is replaced, not doubled — its text is what replays.
        val failed = chat.failedUserItem(retryTurnId)
        val text = failed?.let { it.text.ifEmpty { contentText(it.raw) } }?.takeIf { it.isNotBlank() }
            ?: chat.retryText(retryTurnId)
            ?: run {
                chat.notice = Notice(NoticeKind.Action, "Nothing to retry in this thread.")
                return
            }
        chat.notice = null
        // The header follows the switch once the helm has taken the pinned turn.
        send(text, onAccepted = { chat.routeLabel = alt.label }, model = alt.model, replacing = failed)
    }

    // ------------------------------------------------------------ !cmd shell

    /**
     * `!command` — run a shell command directly (threadless `command/exec`),
     * streamed into the transcript as a local terminal item. Works even while
     * a turn runs; the sandbox is the server's, no approval loop involved.
     */
    fun execShell(command: String) {
        val trimmed = command.trim()
        if (trimmed.isEmpty()) return
        val processId = "${nowMs()}-${clientSeq++}"
        val id = "term-$processId"
        val item = ItemState(id, "tiller/term", buildJsonObject { put("command", trimmed) })
        chat.pushLocal(item)

        scope.launch {
            val result = runCatching {
                client.rpc("command/exec", buildJsonObject {
                    put("command", buildJsonArray { add("/usr/bin/env"); add("bash"); add("-lc"); add(trimmed) })
                    put("processId", processId)
                    put("streamStdoutStderr", true)
                    workdir?.let { put("cwd", it) }
                })
            }
            val body = result.getOrNull() as? JsonObject
            val exit = body?.long("exitCode") ?: -1L
            // Buffered output only arrives when streaming was refused.
            if (item.output.isEmpty()) {
                val buffered = listOfNotNull(body?.str("stdout"), body?.str("stderr"))
                    .filter { it.isNotEmpty() }.joinToString("\n")
                if (buffered.isNotEmpty()) item.output = buffered
                result.exceptionOrNull()?.message?.let { if (item.output.isEmpty()) item.output = it }
            }
            item.raw = buildJsonObject {
                put("command", trimmed)
                put("exitCode", exit)
            }
            item.status = if (exit == 0L) "completed" else "failed"
        }
    }

    // -------------------------------------------------------------- studio

    /** `/img` `/tts` `/video` — proxy-side generation as a local studio item. */
    fun generate(kind: String, prompt: String) {
        val trimmed = prompt.trim()
        if (trimmed.isEmpty()) return
        val id = "gen-${nowMs()}-${clientSeq++}"
        fun stamp(vararg pairs: Pair<String, String?>) = buildJsonObject {
            put("kind", kind)
            put("prompt", trimmed)
            pairs.forEach { (k, v) -> v?.let { put(k, it) } }
        }
        val item = ItemState(id, "tiller/gen", stamp("status" to "working"))
        item.status = "working"
        chat.pushLocal(item)

        scope.launch {
            runCatching {
                when (kind) {
                    "image" -> {
                        val path = client.genImage(trimmed)
                        item.raw = stamp("status" to "done", "path" to path)
                    }
                    "speech" -> {
                        val path = client.genSpeech(trimmed)
                        item.raw = stamp("status" to "done", "path" to path)
                    }
                    else -> {
                        val taskId = client.genVideo(trimmed)
                        // Video is an async task — poll until it lands (~10 min cap).
                        var landed = false
                        for (i in 0 until 120) {
                            delay(5_000)
                            val state = client.pollVideo(taskId)
                            val path = state.str("path")
                            if (path != null) {
                                item.raw = stamp("status" to "done", "path" to path)
                                landed = true
                                break
                            }
                            if (state.str("status") == "failed") {
                                item.raw = stamp("status" to "failed", "error" to (state.str("error") ?: "generation failed"))
                                landed = true
                                break
                            }
                        }
                        if (!landed) item.raw = stamp("status" to "failed", "error" to "timed out")
                    }
                }
            }.onFailure { err ->
                item.raw = stamp("status" to "failed", "error" to (err.message ?: "failed"))
            }
            item.status = item.raw?.str("status")
        }
    }

    // ---------------------------------------------------------- attachments

    val pendingAttachments = mutableStateListOf<PendingAttachment>()
    private val attachmentBytes = mutableMapOf<String, ByteArray>()
    private val attachmentJobs = mutableMapOf<String, Job>()
    private val attachmentUploadMutex = Mutex()
    var attachmentSending by mutableStateOf(false)
        private set
    val uploading: Boolean get() = pendingAttachments.any { it.path == null && it.error == null }

    private class HeldSend(val text: String, val onAccepted: () -> Unit, val onError: (String) -> Unit,
        val model: String?, val replacing: ItemState?, val epoch: Int)
    private var heldSend: HeldSend? by mutableStateOf(null)
    /** A send tapped early is waiting on uploads or the running turn. */
    val sendHeld: Boolean get() = heldSend != null

    private fun releaseHeldSend() {
        val held = heldSend ?: return
        if (held.epoch != conversation || pendingAttachments.isEmpty()) { heldSend = null; return }
        if (pendingAttachments.any { it.path == null && it.error != null }) {
            heldSend = null
            val message = "An upload failed, so nothing was sent. Retry or remove it, then send."
            chat.notice = Notice(NoticeKind.Attachment, message)
            held.onError(message)
            return
        }
        if (uploading || chat.running || attachmentSending) return
        heldSend = null
        send(held.text, held.onAccepted, held.onError, held.model, held.replacing)
    }
    // Compatibility for the existing skill-dispatch branch: any pending file prevents steer.
    private val pendingImage: String? get() = pendingAttachments.firstOrNull()?.id

    fun attachmentReceiver(onAdded: (List<String>) -> Unit = {}): (FilePickResult) -> Unit {
        val epoch = conversation
        return { result -> attachFiles(result, epoch, onAdded) }
    }

    fun attachFiles(result: FilePickResult, conversationEpoch: Int = conversation, onAdded: (List<String>) -> Unit = {}) {
        // Platform chooser callbacks may arrive on a worker thread — and after
        // the operator moved to another conversation. Files belong to the one
        // whose composer opened the picker.
        val epoch = conversationEpoch
        scope.launch {
            if (conversation != epoch) return@launch
            val errors = result.errors.toMutableList()
            val added = mutableListOf<String>()
            for (file in result.files) {
                val name = file.name.ifBlank { "picked.bin" }
                val issue = attachmentSizeError(name, file.bytes.size.toLong()) ?: when {
                    pendingAttachments.size >= MAX_ATTACHMENT_COUNT -> "At most $MAX_ATTACHMENT_COUNT attachments can be pending."
                    attachmentBytes.values.sumOf { it.size.toLong() } + file.bytes.size > MAX_ATTACHMENT_BATCH_BYTES ->
                        "Pending uploads exceed the 50 MiB memory limit. Wait for uploads or remove a file."
                    else -> null
                }
                if (issue != null) { errors += issue; continue }
                val id = freshClientId()
                pendingAttachments += PendingAttachment(id, name, file.bytes.size, attachmentIsImage(name))
                added += id
                attachmentBytes[id] = file.bytes
                retryAttachment(id)
            }
            if (errors.isNotEmpty()) chat.notice = Notice(NoticeKind.Attachment, errors.joinToString("\n"))
            onAdded(added)
        }
    }

    fun attachImage(bytes: ByteArray, name: String) = attachFiles(FilePickResult(listOf(PickedFile(name, bytes))))

    fun removeAttachment(id: String) {
        attachmentJobs.remove(id)?.cancel()
        attachmentBytes.remove(id)
        pendingAttachments.removeAll { it.id == id }
    }

    /** Pending files belong to the conversation they were picked in. */
    fun clearAttachments() {
        attachmentJobs.values.forEach { it.cancel() }
        attachmentJobs.clear()
        attachmentBytes.clear()
        pendingAttachments.clear()
    }

    fun retryAttachment(id: String) {
        val bytes = attachmentBytes[id] ?: return
        val entry = pendingAttachments.firstOrNull { it.id == id } ?: return
        if (attachmentJobs[id]?.isActive == true) return
        fun update(transform: (PendingAttachment) -> PendingAttachment) {
            val index = pendingAttachments.indexOfFirst { it.id == id }
            if (index >= 0) pendingAttachments[index] = transform(pendingAttachments[index])
        }
        update { it.copy(error = null) }
        attachmentJobs[id] = scope.launch {
            try {
                val path = attachmentUploadMutex.withLock { client.upload(bytes, entry.name) }
                update { it.copy(path = path, error = null) }
                attachmentBytes.remove(id)
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                update { it.copy(error = error.message ?: "Upload failed") }
            }
        }
    }

    // -------------------------------------------------------- call reflection

    /** Progress line for the settings row; null when idle. */
    var reflecting by mutableStateOf<String?>(null)
        private set
    var reflectionBatchSummary by mutableStateOf<String?>(null)
        private set

    /** Server-owned presets + the operator's pinned proxy reflection model. */
    var reflectConfig by mutableStateOf<ReflectConfig?>(null)
        private set
    var sttOptions by mutableStateOf<List<String>>(emptyList())
        private set
    var sttModel by mutableStateOf(Storage.get("sttModel") ?: "")
        private set
    var reflectPreset by mutableStateOf(Storage.get("reflectPreset") ?: "full")
        private set

    suspend fun loadReflectConfig() {
        if (reflectConfig == null) runCatching { reflectConfig = client.reflectPresets() }
        if (sttOptions.isEmpty()) runCatching { sttOptions = client.sttModels() }
    }

    /** Tap-cycle: "" = the helm's default chain head. */
    fun cycleSttModel() {
        val options = listOf("") + sttOptions
        val next = options[(options.indexOf(sttModel) + 1).mod(options.size)]
        sttModel = next
        Storage.put("sttModel", next)
    }

    fun cycleReflectPreset() {
        val ids = reflectConfig?.presets?.map { it.id }?.ifEmpty { null } ?: listOf("full")
        val next = ids[(ids.indexOf(reflectPreset) + 1).mod(ids.size)]
        reflectPreset = next
        Storage.put("reflectPreset", next)
    }

    /** Recordings the phone already holds, for the Calls sheet. */
    var recordings by mutableStateOf<List<RecordingMeta>?>(null)
        private set
    var callRows by mutableStateOf<List<kotlinx.serialization.json.JsonObject>>(emptyList())
        private set
    var callError by mutableStateOf<String?>(null)
        private set
    var callConsentLabel by mutableStateOf<String?>(null)
        private set
    private var consentAction: (() -> Unit)? = null

    private fun requestCallConsent(label: String, action: () -> Unit) {
        if (reflecting != null || consentAction != null) return
        callConsentLabel = label
        consentAction = action
    }

    fun cancelCallConsent() { consentAction = null; callConsentLabel = null }

    fun confirmCallConsent() {
        val action = consentAction ?: return
        cancelCallConsent()
        action()
    }

    fun loadCalls() {
        Media.listCallRecordings { rows -> recordings = rows }
        scope.launch {
            runCatching { callRows = client.callHistory(); callError = null }
                .onFailure { callError = it.message ?: "Could not load call history." }
            loadReflectConfig()
        }
    }

    /** Recordings without a successfully attached analysis thread. */
    fun pendingCallRecordings(): List<RecordingMeta> {
        val analyzedFiles = callRows.mapNotNull { row ->
            row.str("file")?.takeIf { row.str("threadId") != null }
        }.toSet()
        return recordings.orEmpty().filterNot { it.name in analyzedFiles }
    }

    private suspend fun loadRecording(meta: RecordingMeta): PickedFile? {
        val result = CompletableDeferred<PickedFile?>()
        Media.loadRecording(meta.id, meta.name) { picked ->
            if (!result.isCompleted) result.complete(picked)
        }
        return withTimeoutOrNull(30_000) { result.await() }
    }

    private suspend fun analyzeCall(
        file: PickedFile,
        contact: String?,
        progress: (String) -> Unit,
        onOpened: () -> Unit,
    ) {
        if (file.bytes.size > 29_000_000) {
            throw IllegalArgumentException("${file.name} is over the 30MB transcription cap.")
        }
        loadReflectConfig()
        progress("transcribing ${file.name}…")
        val transcript = client.transcribe(file.bytes, file.name, sttModel.ifBlank { null })
        if (transcript.isBlank()) {
            throw IllegalStateException("The transcription for ${file.name} came back empty.")
        }
        progress("opening reflection for ${file.name}…")
        val who = contact ?: RecordingMeta("", file.name, 0, 0, 0).contact
        val prepared = client.reflectPrepare(who, file.name, reflectPreset, transcript)
        val prompt = prepared.str("prompt")
            ?: throw IllegalStateException("The helm returned no reflection prompt for ${file.name}.")
        val pin = prepared.str("model")
            ?: throw IllegalStateException("No reflection model is configured on this helm.")
        sendPinned(prompt, pin, prepared.str("provider"), onOpened)
        val callId = prepared.str("callId")
        val threadId = chat.threadId
        if (callId != null && threadId != null) {
            client.attachCallThread(callId, threadId)
        }
    }

    /** Analyze a recording straight off the device list. */
    fun reflectRecording(meta: RecordingMeta, onOpened: () -> Unit) {
        requestCallConsent(meta.name) { reflectRecordingConfirmed(meta, onOpened) }
    }

    private fun reflectRecordingConfirmed(meta: RecordingMeta, onOpened: () -> Unit) {
        if (reflecting != null) return
        reflectionBatchSummary = null
        scope.launch {
            try {
                reflecting = "loading ${meta.name}…"
                val picked = loadRecording(meta)
                    ?: throw IllegalStateException("Couldn't read ${meta.name}.")
                analyzeCall(picked, meta.contact, { reflecting = it }, onOpened)
                runCatching { callRows = client.callHistory() }
            } catch (err: Throwable) {
                if (err !is StaleConversation) {
                    callError = err.message ?: "Reflection failed."
                    chat.notice = Notice(NoticeKind.Action, err.message ?: "reflection failed")
                }
            } finally {
                reflecting = null
            }
        }
    }

    /**
     * A call recording → exact selected transcription model → reflect-prepare
     * on the helm (injects the CONTACT and the
     * memory of earlier calls with them, records call history) → a fresh
     * thread PINNED to the reflection model — zero engine quota.
     */
    fun reflectCall(file: PickedFile, contact: String? = null, onOpened: () -> Unit) {
        requestCallConsent(file.name) { reflectCallConfirmed(file, contact, onOpened) }
    }

    private fun reflectCallConfirmed(file: PickedFile, contact: String?, onOpened: () -> Unit) {
        if (reflecting != null) return
        reflectionBatchSummary = null
        scope.launch {
            try {
                analyzeCall(file, contact, { reflecting = it }, onOpened)
                runCatching { callRows = client.callHistory() }
            } catch (err: Throwable) {
                if (err !is StaleConversation) {
                    callError = err.message ?: "Reflection failed."
                    chat.notice = Notice(NoticeKind.Action, err.message ?: "reflection failed")
                }
            } finally {
                reflecting = null
            }
        }
    }

    /**
     * Sequentially transcribe every visible recording that does not already
     * have an attached reflection thread. Sequential loading keeps memory and
     * STT traffic bounded; each successful call still gets its own pinned
     * analysis thread. The sheet remains open so progress and failures stay
     * visible and every resulting row can be opened deliberately.
     */
    fun reflectAllRecordings() {
        val count = pendingCallRecordings().size
        if (count == 0) { reflectionBatchSummary = "Every visible recording has a reflection thread."; return }
        requestCallConsent("$count recordings") { reflectAllRecordingsConfirmed() }
    }

    private fun reflectAllRecordingsConfirmed() {
        if (reflecting != null) return
        val pending = pendingCallRecordings()
        if (pending.isEmpty()) {
            reflectionBatchSummary = "Every visible recording already has an analysis thread."
            return
        }
        reflectionBatchSummary = null
        scope.launch {
            var succeeded = 0
            val failures = mutableListOf<String>()
            try {
                pending.forEachIndexed { index, meta ->
                    val prefix = "${index + 1}/${pending.size}"
                    try {
                        reflecting = "$prefix · loading ${meta.name}…"
                        val picked = loadRecording(meta)
                            ?: throw IllegalStateException("couldn't read ${meta.name}")
                        analyzeCall(
                            picked,
                            meta.contact,
                            { step -> reflecting = "$prefix · $step" },
                            onOpened = {},
                        )
                        succeeded += 1
                    } catch (err: Throwable) {
                        failures += (err.message ?: meta.name)
                    }
                }
                runCatching { callRows = client.callHistory() }
                reflectionBatchSummary = buildString {
                    append("$succeeded of ${pending.size} reflection threads started")
                    if (failures.isNotEmpty()) append(" · ${failures.size} failed")
                }
                if (failures.isNotEmpty()) {
                    chat.notice = Notice(
                        NoticeKind.Error,
                        "${failures.size} call analyses failed. ${failures.first()}",
                    )
                }
            } finally {
                reflecting = null
            }
        }
    }

    /** Home telemetry → a pinned proxy thread recommending automations. */
    var insightsBusy by mutableStateOf(false)
        private set

    fun homeInsights(onOpened: () -> Unit) {
        if (insightsBusy) return
        insightsBusy = true
        scope.launch {
            try {
                val body = client.homeInsights()
                val prompt = body.str("prompt")
                    ?: throw IllegalStateException("the helm returned no insights prompt")
                val pin = body.str("model")
                    ?: throw IllegalStateException("No insights model is configured on this helm.")
                sendPinned(prompt, pin, body.str("provider"), onOpened)
            } catch (err: Throwable) {
                if (err !is StaleConversation) chat.notice = Notice(NoticeKind.Action, err.message ?: "insights failed")
            } finally {
                insightsBusy = false
            }
        }
    }

    /**
     * New thread pinned to an explicit model/provider, one turn on it. The
     * global picker stays untouched — pinning must not steal the composer.
     */
    private suspend fun sendPinned(
        text: String,
        pinModel: String,
        pinProvider: String?,
        onOpened: () -> Unit,
    ) {
        newThread()
        val epoch = conversation
        val mode = modeById(modeId)
        val started = client.startThread(buildJsonObject {
            put("model", pinModel)
            pinProvider?.let { put("modelProvider", it) }
            workdir?.let { put("cwd", it) }
            put("approvalPolicy", mode.approvalPolicy)
            put("sandbox", mode.sandbox)
        }) ?: throw IllegalStateException("The engine did not return a thread id.")
        // The operator navigated while the engine was starting: leave the
        // conversation they moved to untouched. Callers treat this as a cancel.
        if (conversation != epoch) throw StaleConversation()
        val (id, cwd) = started
        Storage.put("threadId", id)
        chat.threadId = id
        chat.routeLabel = if (pinProvider != null) "$pinProvider · $pinModel" else pinModel
        cwd?.let { chat.cwd = it }
        onOpened()
        val clientId = freshClientId()
        val local = ItemState("local-$clientId", "userMessage", null)
        local.text = text
        chat.pushLocal(local)
        chat.jumpToLatest++
        chat.running = true
        chat.turnStartedAt = nowMs()
        chat.awaitingTurn = true
        chat.progressAt = chat.clock()
        client.startTurn(id, clientId, textInput(text), buildJsonObject {
            // Proxy upstreams cap at 'high'; a session effort of xhigh would
            // fail the pinned turn outright.
            put("effort", if (effort in listOf("none", "low", "medium", "high")) effort else "high")
            put("model", pinModel)
        })
        refreshThreads()
    }
}

/** One reflection preset, served by the helm so new ones are a server edit. */
data class ReflectPreset(val id: String, val label: String, val prompt: String)

data class ReflectConfig(
    val presets: List<ReflectPreset>,
    val model: String?,
    val provider: String?,
)

private val CALL_REFLECT_PROMPT = """
I'm sharing an auto-generated transcript of a phone call I took part in
(machine-transcribed — expect some noise, and speaker labels may be missing).
Reflect on it for me from every angle:

1. **The call in one breath** — what happened, in 2-3 sentences.
2. **Timeline** — the beats of the conversation, in order.
3. **What each side wanted** — stated goals vs what was implied between the lines.
4. **Hard facts** — every commitment, number, date, name and deadline mentioned,
   and who owns each one.
5. **The other side** — tone, tactics, pressure points, what they may be
   holding back, and what they likely think I want.
6. **Me** — what I did well, what I missed, where I was unclear or conceded
   more than I needed to.
7. **Risks & red flags** — anything I should be careful about.
8. **Next moves** — concrete recommendations, plus a short draft follow-up
   message I could send.

Answer in the language the call was held in. Don't run any tools — work from
the transcript alone.

--- TRANSCRIPT ---
""".trimIndent() + "\n"

/**
 * The helm no longer holds the prompt a decision was for: answered from another device, expired
 * with its run, or a child that died (the helm says so and resolves it itself). Mirrors the web
 * client's `isGoneError`. Only a [HelmError] qualifies — a transport failure proves nothing.
 */
internal fun isGoneDecision(err: Throwable): Boolean {
    if (err !is HelmError) return false
    val message = err.message ?: return false
    return Regex("→ (404|410)\\b").containsMatchIn(message) ||
        Regex("(?i)\\b(is gone|already (resolved|answered|decided)|no (longer )?pending|not pending|expired|unknown approval)\\b").containsMatchIn(message)
}

/** How many times a thread open is attempted before its failure is shown. */
internal const val RESUME_ATTEMPTS = 4

/**
 * A transport failure (refused, reset, timed out) or a 5xx is the helm being
 * restarted or overloaded; a 4xx answer is the helm refusing this thread.
 */
internal fun isTransientResumeFailure(err: Throwable): Boolean =
    err !is HelmError || Regex("→ 5\\d\\d\\b").containsMatchIn(err.message ?: "")

/**
 * The helm answered "I don't have that verb": an older build without
 * `turn/terminal-steer`. Only a [HelmError] qualifies (transport failures are
 * not a reason to run the fallback), and only when its message says so — the
 * claude engine's "does not support <method>", the terminal path's "… is not
 * supported", a JSON-RPC "method not found"/"unknown method", or a 404/501. A
 * genuine steer refusal ("terminal did not accept input") is never one.
 */
internal fun isUnknownMethodFailure(err: Throwable): Boolean {
    if (err !is HelmError) return false
    val message = err.message ?: return false
    return Regex("→ (404|501)\\b").containsMatchIn(message) ||
        Regex("(?i)(unknown method|method not found|does not support|not supported|unsupported method|unknown rpc)").containsMatchIn(message)
}
