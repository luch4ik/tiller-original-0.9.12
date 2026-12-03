package online.luchik.helm.ui

import androidx.compose.runtime.collectAsState
import online.luchik.helm.VoicePresentation

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import online.luchik.helm.ui.HostedTextField as BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import androidx.compose.runtime.CompositionLocalProvider
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import online.luchik.helm.DesktopBridge
import online.luchik.helm.appPlatform
import online.luchik.helm.attachmentDropTarget
import online.luchik.helm.Haptics
import online.luchik.helm.Media
import online.luchik.helm.state.Approval
import online.luchik.helm.state.Clarify
import online.luchik.helm.state.ConnState
import online.luchik.helm.state.DeliveryStage
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.ItemState
import online.luchik.helm.state.NoticeKind
import online.luchik.helm.state.Skill
import online.luchik.helm.state.Verdict
import online.luchik.helm.state.compact
import online.luchik.helm.state.contextLeft
import online.luchik.helm.state.modeById
import online.luchik.helm.state.noticeCopy
import online.luchik.helm.state.nowMs
import online.luchik.helm.state.str
import online.luchik.helm.state.bool
import online.luchik.helm.state.stripShellWrapper

/** Which sheet the chat wants opened — the host (App) owns sheet state. */
enum class SheetKind { Models, Mode, Workdir, Settings, Home, Calls, Voice, Music }

/**
 * The assistant's surface names (`open_ui` → `tiller/uiOpen`) mapped onto the app's
 * own screens. Anything unrecognised returns null: the model supplies these names,
 * so an unknown one is reported as a no-op rather than silently opening something
 * else — and "music" is the one that starts a microphone.
 */
internal fun sheetKindFor(surface: String): SheetKind? = when (surface.trim().lowercase()) {
    "music" -> SheetKind.Music
    "settings" -> SheetKind.Settings
    "models" -> SheetKind.Models
    "mode" -> SheetKind.Mode
    "home" -> SheetKind.Home
    "calls" -> SheetKind.Calls
    "voice" -> SheetKind.Voice
    "workdir" -> SheetKind.Workdir
    else -> null
}

/** `/img …`, `/tts …`, `/video …` — composer slash routes into the studio. */
private val studioSlashRe = Regex("^/(img|image|tts|say|video|vid)\\s+([\\s\\S]+)$")

/**
 * `shazam` / `recognize music` — the composer's route into the music sheet, which
 * listens for ten seconds and names the track. Matched against the whole message
 * so a sentence that merely mentions the word still reaches the model.
 */
private val musicPhraseRe = Regex("^(shazam|recogni[sz]e music)[.!?]*$", RegexOption.IGNORE_CASE)

internal fun Clarify.belongsTo(threadId: String?): Boolean =
    this.threadId == null || this.threadId == threadId

internal fun Approval.belongsTo(threadId: String?): Boolean {
    val requestThread = params.str("threadId") ?: params.str("thread_id")
    return requestThread == null || requestThread == threadId
}

@Composable
fun ChatScreen(
    session: HelmSession,
    draft: TextFieldState,
    onMenu: () -> Unit,
    onOpenSheet: (SheetKind) -> Unit,
    onItemMenu: (ItemState) -> Unit,
    /** Expanded desktop layout: approvals are decided in the context pane, not inline. */
    decisionsInPane: Boolean = false,
) {
    val chat = session.chat
    val approvalPending = session.approvals.any { it.belongsTo(chat.threadId) } && !decisionsInPane
    val clarifyPending = session.clarifies.any { it.belongsTo(chat.threadId) }
    var dropHover by remember { mutableStateOf(false) }
    // Hoisted so every TurnView keeps skipping: an undelivered correction back into the composer.
    val onEditAgain: (String) -> Unit = remember(session, draft) { { text -> editAgain(session, draft, text) } }
    // Scroll position and the unseen counter belong to one conversation; a
    // thread switch starts them over instead of clamping the new list to the
    // old offset. (The id adoption after a first send does not bump the epoch.)
    val listState = remember(session.conversation) { LazyListState() }
    val scope = rememberCoroutineScope()

    // reverseLayout: index 0 is the visual bottom — pinned means "at bottom".
    val pinned by remember(listState) { derivedStateOf { !listState.canScrollBackward } }
    var unseen by remember(session.conversation) { mutableIntStateOf(0) }
    val lastCount = remember(session.conversation) { mutableIntStateOf(chat.items.size) }

    // Observed off composition: reading the tail's text length in the body
    // recomposed the whole screen on every streamed delta just to re-key this.
    LaunchedEffect(listState, session.conversation) {
        snapshotFlow {
            Triple(chat.items.size, chat.items.lastOrNull()?.let { it.text.length + it.output.length } ?: 0, pinned)
        }.collect { (count, _, atBottom) ->
            if (count > lastCount.intValue && !atBottom) {
                unseen += count - lastCount.intValue
            }
            lastCount.intValue = count
            if (atBottom) {
                unseen = 0
                listState.requestScrollToItem(0)
            }
        }
    }

    // The operator's own send lands them on the newest row even when they were
    // reading further up; rows from elsewhere keep feeding the unseen counter.
    LaunchedEffect(listState, session.conversation) {
        snapshotFlow { chat.jumpToLatest }.drop(1).collect {
            unseen = 0
            listState.animateScrollToItem(0)
        }
    }

    Column(
        Modifier.fillMaxSize().imePadding()
            // The normal composer owns this inset. Decision cards replace it,
            // so keep their transcript above navigation (and consume no extra
            // inset when the IME already occupies that space).
            .then(if (approvalPending || clarifyPending) Modifier.navigationBarsPadding() else Modifier)
            .attachmentDropTarget(onHover = { dropHover = it }, onDrop = { session.attachFiles(it) }),
    ) {
        TillerTopBar(session, onMenu, onOpenSheet)

        // The room's glow re-lights on what happens here: a turn starting/ending breathes and pulses,
        // every new item lifts it (tool calls a little more), so the screen feels alive while it works.
        LaunchedEffect(chat.running) { online.luchik.helm.ui.fx.Glow.running(chat.running) }
        val itemCount = chat.items.size
        LaunchedEffect(itemCount) {
            val last = chat.items.lastOrNull() ?: return@LaunchedEffect
            val tool = last.type.contains("command", ignoreCase = true) || last.type.contains("tool", ignoreCase = true) || last.type.contains("mcp", ignoreCase = true)
            online.luchik.helm.ui.fx.Glow.pulse(if (tool) 0.9f else 0.75f, if (tool) 1200 else 900)
        }

        // Never in the car: installing opens the system installer on the phone, mid-drive.
        if (LocalSheetHost.current != SheetHost.Car) UpdateBanner(session)

        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                chat.hydrating -> OpeningThread()
                chat.items.isEmpty() && chat.notice == null && !chat.running && !approvalPending && !clarifyPending -> { online.luchik.helm.ui.fx.BackdropAnimated(); Hero(session, draft, onOpenSheet) }
                else -> Transcript(session, listState, onItemMenu, decisionsInPane, onEditAgain)
            }

            JumpPill(
                visible = unseen > 0 && !pinned,
                onJump = {
                    unseen = 0
                    scope.launch { listState.animateScrollToItem(0) }
                },
            )

            // Liquid sweep over the content area whenever the thread changes.
            FluidVeil(trigger = chat.threadId)
        }

        chat.notice?.let { NoticeCard(session) }
        chat.undeliveredSteer?.let { text -> UndeliveredSteerLine { onEditAgain(text) } }
        VoiceStage(session)

        // Approval and clarification already contain their own response
        // surface. Keeping the ordinary composer below either one creates two
        // competing answers to the same turn and obscures what the run is
        // waiting for.
        if (!approvalPending && !clarifyPending) {
            // The open drawer's scrim is 50 % black, so the composer glass and the suggestion strip
            // showed through beside it (device capture 80-drawer-live, owner 17:5x). Fade the whole
            // bottom bar with the drawer's own travel — a draw-phase read, no recomposition, no timer.
            val drawerProgress = LocalDrawerProgress.current
            Column(Modifier.fillMaxWidth().graphicsLayer { alpha = composerAlphaFor(drawerProgress()) }) {
                if (dropHover) {
                    Text(
                        "Drop to attach",
                        style = MaterialTheme.typography.labelMedium,
                        color = Palette.Accent,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 4.dp),
                    )
                }
                if (chat.threadId != null) StripRow(session, onOpenSheet)
                TillerComposer(session, draft, onOpenSheet)
            }
        }
    }
}

/** A newer build is published on this helm — one quiet neutral line. */
@Composable
private fun UpdateBanner(session: HelmSession) {
    AnimatedVisibility(
        visible = session.updateAvailable != null || session.updateProgress != null || session.installRecordWarning != null,
        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + expandVertically(Motion.enterTween(240))),
        exit = Motion.exitOrNone(fadeOut(Motion.exitTween(120)) + shrinkVertically(Motion.exitTween(180))),
    ) {
        val version = session.updateAvailable
        val line = session.updateProgress ?: version?.let { tr("Update ready") + " · " + it } ?: session.installRecordWarning
            ?: return@AnimatedVisibility
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp)
                .padding(start = 8.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
        ) {
            StrokeIcon(Glyph.ArrowDown, MaterialTheme.colorScheme.onSurfaceVariant, 15.dp)
            Spacer(Modifier.width(9.dp))
            // An Android Auto build installs in-app: its progress or failure replaces the offer line;
            // with no offer, the line can be its install-record warning.
            val progress = session.updateProgress
            Text(
                line,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
            )
            if (!session.updateBusy && version != null) Text(
                if (progress != null) "Retry" else "Install",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier
                    .pressable { session.installUpdate() }
                    .heightIn(min = 44.dp)
                    .wrapContentHeight()
                    .padding(horizontal = 10.dp),
            )
            if (!session.updateBusy) Box(
                Modifier.size(44.dp)
                    .semantics { contentDescription = "Dismiss update" }
                    .pressable { session.dismissUpdate() },
                contentAlignment = Alignment.Center,
            ) {
                StrokeIcon(Glyph.Close, MaterialTheme.colorScheme.onSurfaceVariant, 13.dp)
            }
        }
    }
}

// ------------------------------------------------------------------ topbar

@Composable
private fun TillerTopBar(session: HelmSession, onMenu: () -> Unit, onOpenSheet: (SheetKind) -> Unit) {
    val chat = session.chat
    val running = chat.running
    val scope = rememberCoroutineScope()
    val waitingElsewhere = session.waitingThreadIds().filter { it != chat.threadId }
    val waiting = session.clarifies.any { it.belongsTo(chat.threadId) } ||
        session.approvals.any { it.belongsTo(chat.threadId) }
    val contextTitle = chat.threadName?.takeIf { it.isNotBlank() }
        ?: if (chat.threadId == null) "Tiller" else "Conversation"
    // A watched (terminal-owned) thread whose transcript the helm just pushed rows for reads
    // "Watching · live"; the flag decays on its own — set by the event, not by a ticker.
    var liveActivity by remember { mutableStateOf(false) }
    LaunchedEffect(chat.liveActivityAt) {
        if (chat.liveActivityAt == null) { liveActivity = false; return@LaunchedEffect }
        liveActivity = true
        delay(LIVE_ACTIVITY_SHOW_MS)
        liveActivity = false
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(start = 8.dp, end = 8.dp, top = 4.dp, bottom = 6.dp),
    ) {
        TopBarButton(Glyph.Menu, "Open threads", onMenu)
        TopBarButton(Glyph.Plus, "New thread") { session.newThread() }
        Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                contextTitle,
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onBackground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val subtitle = modelLabel(chat.routeLabel?.takeIf { it.isNotBlank() }
                ?: session.model?.label
                ?: "new thread")
            if (waitingElsewhere.isNotEmpty()) {
                val id = waitingElsewhere.first()
                val title = session.threads.firstOrNull { it.id == id }?.title?.takeIf { it.isNotBlank() }
                    ?: session.sessions.firstOrNull { it.id == id }?.title ?: "another thread"
                Text("${waitingElsewhere.size} waiting · $title", color = Palette.Accent,
                    style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.pressable { scope.launch { session.openThread(id) } })
            } else AnimatedContent(
                targetState = Triple(running to waiting, session.displayConn, subtitle),
                transitionSpec = {
                    Motion.contentOrNone(
                        (fadeIn(Motion.enterTween(180)) + slideInVertically(Motion.enterTween(180)) { it / 3 })
                            .togetherWith(fadeOut(Motion.exitTween(120))),
                    )
                },
                label = "connection-label",
            ) { (active, conn, host) ->
                ConnectionLabel(active.first, conn, chat.readOnly, host, active.second, liveActivity)
            }
        }
        // Music recognition's own home — it used to be buried in Settings, and it
        // also balances Menu+Plus on the left (two buttons either side).
        TopBarButton(Glyph.Waveform, "Recognize music") { onOpenSheet(SheetKind.Music) }
        TopBarButton(Glyph.Gear, "Settings") { onOpenSheet(SheetKind.Settings) }
    }
}

@Composable
internal fun TopBarButton(glyph: Glyph, label: String, onTap: () -> Unit) {
    Box(
        Modifier
            .size(44.dp)
            // The label must reach the accessibility tree — TalkBack and UI
            // automation are both blind to a bare glyph.
            .semantics { contentDescription = label }
            .pressable { onTap() },
        contentAlignment = Alignment.Center,
    ) {
        StrokeIcon(glyph, MaterialTheme.colorScheme.onBackground, 17.dp)
    }
}

@Composable
private fun ConnectionLabel(active: Boolean, conn: ConnState, readOnly: Boolean, host: String, waiting: Boolean = false, liveActivity: Boolean = false) {
    // Deliberately not animated. This used to be an animateColorAsState over
    // 180ms that could never once run: every input to its target — `active`
    // and `conn` — is also part of the AnimatedContent key that wraps this
    // composable, so any change that would have moved the colour replaced the
    // whole instance instead, and a fresh animateColorAsState initialises *at*
    // its target. The crossfade one level up is the transition; the dot just
    // needs to be the right colour when it arrives.
    val dotColor = when {
        conn == ConnState.Online -> Palette.Ok
        else -> MaterialTheme.colorScheme.outline
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(6.dp).background(dotColor, CircleShape))
        Spacer(Modifier.width(6.dp))
        Text(
            connectionStatusLabel(active, conn, readOnly, host, waiting, liveActivity),
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** How long "Watching · live" stays up after the last pushed transcript row. */
internal const val LIVE_ACTIVITY_SHOW_MS = 20_000L

internal fun connectionStatusLabel(active: Boolean, conn: ConnState, readOnly: Boolean, host: String, waiting: Boolean, liveActivity: Boolean = false): String = when {
    conn == ConnState.AuthRequired -> "Sign in required"
    conn != ConnState.Online -> "Reconnecting…"
    waiting -> "Waiting for you · $host"
    readOnly && liveActivity -> "Watching · live · $host"
    readOnly -> "Watching · $host"
    active -> "Working · $host"
    else -> host
}

/** Connection trouble belongs to the shell; live work belongs to its turn. */
@Composable
private fun RunStatusLine(session: HelmSession, waiting: Boolean, inline: Boolean = false) {
    val chat = session.chat
    if (!chat.running || session.paused || session.conn != ConnState.Online) return
    var now by remember(chat.threadId) { mutableStateOf(nowMs()) }
    LaunchedEffect(chat.running) { while (chat.running) { now = nowMs(); delay(1_000) } }
    val activeItem = chat.items.lastOrNull { it.id == chat.activeItemId }
    val status = online.luchik.helm.state.runStatus(
        conn = session.conn, running = chat.running, now = now,
        awaitingTurn = chat.awaitingTurn, activeItemType = activeItem?.type,
        toolLabel = activeItem?.let { online.luchik.helm.state.fallbackNarration(it).doing }.orEmpty(),
        approvalPending = session.approvals.any { it.belongsTo(chat.threadId) },
        clarifyPending = session.clarifies.any { it.belongsTo(chat.threadId) },
        watching = chat.readOnly, turnStartedAt = chat.turnStartedAt, progressAt = chat.progressAt,
        stalledForMs = chat.stall?.silentFor(now), stalledAlive = chat.stall?.alive == true, stopRequestedAt = chat.stopRequestedAt,
    ) ?: return
    if (status.phase == online.luchik.helm.state.RunPhase.Tool) return
    Column(Modifier.fillMaxWidth().padding(start = if (inline) 16.dp else 20.dp, end = 20.dp, top = 6.dp, bottom = 8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (inline) {
                RunSpinner(size = 12.dp, color = Palette.Accent, strokeWidth = 1.5.dp)
                Spacer(Modifier.width(8.dp))
            }
            Text(status.label, style = MaterialTheme.typography.bodySmall, color = Palette.TextDim,
                modifier = Modifier.weight(1f), maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
        if (status.actions.isNotEmpty()) Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
            status.actions.forEach { action ->
                val label = when (action) {
                    online.luchik.helm.state.RunAction.Stop -> "Stop"
                    online.luchik.helm.state.RunAction.Retry -> "Retry"
                    online.luchik.helm.state.RunAction.MarkStopped -> "Mark stopped"
                }
                Text(label, style = MaterialTheme.typography.bodySmall, color = Palette.Text,
                    modifier = Modifier.heightIn(min = 40.dp).wrapContentHeight().pressable {
                        when (action) {
                            online.luchik.helm.state.RunAction.Stop -> session.interrupt()
                            online.luchik.helm.state.RunAction.Retry -> session.retryStuckTurn()
                            online.luchik.helm.state.RunAction.MarkStopped -> session.markStopped()
                        }
                    })
            }
        }
    }

}

internal fun runProgressLabel(conn: ConnState, waiting: Boolean, item: ItemState?): String = when {
    conn == ConnState.AuthRequired -> "Sign in required — run status unavailable"
    conn != ConnState.Online -> "Reconnecting — live progress unavailable"
    waiting -> "Waiting for your response"
    item == null -> "Thinking"
    item.type == "agentMessage" -> "Receiving response"
    item.type == "reasoning" -> "Thinking"
    item.type == "plan" -> "Updating plan"
    else -> online.luchik.helm.state.fallbackNarration(item).doing.ifBlank { "Working" }
}

// -------------------------------------------------------------- transcript

/**
 * An undelivered correction goes back to the composer as a new message (the web's "Edit and
 * send again"): the words replace the draft, and the line above the composer has done its job.
 */
private fun editAgain(session: HelmSession, draft: TextFieldState, text: String) {
    draft.setTextAndPlaceCursorAtEnd(text)
    session.chat.undeliveredSteer = null
}

/** A mid-turn correction the run ended without reading — the web's problem line, same words. */
@Composable
private fun UndeliveredSteerLine(onEditAgain: () -> Unit) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 20.dp, vertical = 4.dp)
            .semantics(mergeDescendants = true) {},
    ) {
        Text(
            tr("That follow-up was not delivered."),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f, fill = false),
        )
        Text(
            tr("Edit and send again"),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier
                .heightIn(min = 44.dp)
                .pressable(scaleTo = 0.96f) { onEditAgain() }
                .padding(vertical = 12.dp, horizontal = 2.dp),
        )
    }
}

@Composable
private fun Transcript(
    session: HelmSession,
    listState: androidx.compose.foundation.lazy.LazyListState,
    onItemMenu: (ItemState) -> Unit,
    decisionsInPane: Boolean = false,
    onEditAgain: (String) -> Unit = {},
) {
    val chat = session.chat
    // Regrouped when the list (or a row's type/steered flag) changes — not on
    // every streamed delta that recomposes the transcript.
    val grouped by remember(chat) { derivedStateOf { groupTurns(chat.items) } }
    val turns = grouped.ifEmpty {
        // An approval can precede the first streamed item. It still belongs
        // inside the current turn, not in an unrelated dock below the list.
        if (chat.running || session.approvals.any { it.belongsTo(chat.threadId) } ||
            session.clarifies.any { it.belongsTo(chat.threadId) }) {
            listOf(TurnGroup("pending-${chat.threadId}", null, emptyList()))
        } else emptyList()
    }
    // Before a lazily started thread has an id, name the engine the selected
    // route lands on (the helm default is hermes) instead of "Codex".
    val title = when {
        chat.threadId?.startsWith("claude-") == true -> "Claude"
        chat.threadId?.startsWith("hermes-") == true -> "Hermes"
        chat.threadId != null -> "Codex"
        session.model?.provider == "claude" -> "Claude"
        session.model == null || session.model?.provider == "hermes" -> "Hermes"
        else -> "Codex"
    }

    // Hoisted: an inline lambda capturing `index` was a fresh instance per row
    // per recomposition, which defeated TurnView's skipping.
    val decisionDock: @Composable () -> Unit = remember(session, decisionsInPane) {
        { if (!decisionsInPane) ApprovalControlDock(session); ClarifyControlDock(session) }
    }
    val noDecision: @Composable () -> Unit = remember { {} }
    val onResend: (ItemState) -> Unit = remember(session) { { item -> session.resend(item) } }

    val narrationClock = remember { mutableStateOf(nowMs()) }
    LaunchedEffect(Unit) { while (true) { delay(15_000); narrationClock.value = nowMs() } }
    CompositionLocalProvider(LocalArtifactThreadId provides chat.threadId, LocalToolClock provides narrationClock) {
    LazyColumn(
        state = listState,
        reverseLayout = true,
        // Keep short conversations at the top without changing reverse-list
        // indices or the existing live-tail/reconnect scroll contract.
        verticalArrangement = Arrangement.Top,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
    ) {
        items(
            count = turns.size,
            key = { turns[turns.size - 1 - it].key },
            contentType = { "turn" },
        ) { rev ->
            val index = turns.size - 1 - rev
            val group = turns[index]
            TurnView(
                group = group,
                phase = phaseOf(group, isTail = index == turns.lastIndex, running = chat.running),
                isLatestTurn = index == turns.lastIndex,
                title = title,
                activeItemId = chat.activeItemId,
                client = session.client,
                onItemMenu = onItemMenu,
                context = listOfNotNull(
                    group.items.lastOrNull { it.footer != null }?.footer,
                ).joinToString("  ·  "),
                hasDecision = index == turns.lastIndex && (
                    (!decisionsInPane && session.approvals.any { it.belongsTo(chat.threadId) }) ||
                        session.clarifies.any { it.belongsTo(chat.threadId) }
                    ),
                decision = if (index == turns.lastIndex) decisionDock else noDecision,
                liveProgress = if (index == turns.lastIndex && chat.running && session.conn == ConnState.Online) {
                    { RunStatusLine(session, session.approvals.any { it.belongsTo(chat.threadId) } || session.clarifies.any { it.belongsTo(chat.threadId) }, inline = true) }
                } else null,
                stage = group.user?.let(chat::deliveryStage) ?: DeliveryStage.Done,
                onResend = onResend,
                onEditAgain = onEditAgain,
                modifier = Modifier.padding(bottom = if (rev == 0) 4.dp else 22.dp),
            )
        }
    }
    }
}

@Composable
private fun OpeningThread() {
    Row(
        Modifier.fillMaxSize().padding(bottom = 80.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RunSpinner()
        Spacer(Modifier.width(12.dp))
        Text(
            tr("Opening thread…"),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun BoxScope.JumpPill(visible: Boolean, onJump: () -> Unit) {
    AnimatedVisibility(
        visible = visible,
        enter = Motion.enterOrNone(
            fadeIn(Motion.enterTween(170)) + slideInVertically(Motion.enterTween(220)) { it / 2 } +
                scaleIn(spring(dampingRatio = Spring.DampingRatioMediumBouncy), initialScale = 0.76f),
        ),
        exit = Motion.exitOrNone(
            fadeOut(Motion.exitTween(120)) + slideOutVertically(Motion.exitTween(160)) { it / 2 } + scaleOut(Motion.exitTween(140)),
        ),
        modifier = Modifier.align(Alignment.BottomEnd).padding(end = 18.dp, bottom = 14.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(48.dp)
                .background(MaterialTheme.colorScheme.surfaceContainerHigh, CircleShape)
                .pressable { onJump() },
        ) {
            StrokeIcon(Glyph.ArrowDown, MaterialTheme.colorScheme.onSurface, 17.dp)
        }
    }
}

// ------------------------------------------------------------------ notice

@Composable
private fun NoticeCard(session: HelmSession) {
    val notice = session.chat.notice ?: return
    val copy = noticeCopy(notice.kind)
    val shape = RoundedCornerShape(18.dp)

    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 5.dp)
            .background(MaterialTheme.colorScheme.surfaceContainerHigh, shape)
            .padding(horizontal = 14.dp, vertical = 11.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                copy.title,
                style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.weight(1f),
            )
            Box(Modifier.size(32.dp).pressable { session.dismissNotice() }, contentAlignment = Alignment.Center) {
                StrokeIcon(Glyph.Close, MaterialTheme.colorScheme.onSurfaceVariant, 13.dp)
            }
        }
        Text(
            notice.message,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 4,
            overflow = TextOverflow.Ellipsis,
        )
        copy.hint?.let { hint ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (notice.kind == NoticeKind.Context) {
                    Text(
                        tr("New thread"),
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.pressable { session.newThread() }.padding(vertical = 4.dp),
                    )
                }
            }
        }
        // Models that answered a live ping seconds ago — plain pressable text,
        // one per alternative; the retry replays this turn on the same thread.
        if (notice.alternatives.isNotEmpty()) {
            Text(
                tr("Routes that passed a recent check:"),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 4.dp),
            )
            FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                notice.alternatives.forEach { alt ->
                    Text(
                        tr("Retry with") + " " + alt.label,
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.pressable { session.retryWith(alt) }.padding(vertical = 4.dp, horizontal = 2.dp),
                    )
                }
            }
        }
    }
}

// -------------------------------------------------------------------- hero

@Composable
private fun Hero(session: HelmSession, draft: TextFieldState, onOpenSheet: (SheetKind) -> Unit) {
    val inCar = LocalSheetHost.current == SheetHost.Car
    val showLaptopSessions = online.luchik.helm.state.AppPreferences.showLaptopSessions
    val language = online.luchik.helm.state.AppPreferences.language
    val starters = remember(showLaptopSessions, language) { listOf(
        online.luchik.helm.state.Suggestion(tr(if (showLaptopSessions) "Summarize my active sessions" else "Explain a topic"), 0),
        online.luchik.helm.state.Suggestion(tr("Help me review a file"), 0),
        online.luchik.helm.state.Suggestion(tr("Plan my next steps"), 0),
    ) }
    // The list lives on the session (fetched once, cached); the hero only renders it. Three slots always.
    LaunchedEffect(showLaptopSessions) { if (showLaptopSessions) session.ensureSuggestions() }
    val fetched = session.suggestions
    val loadingSuggestions = showLaptopSessions && fetched == null
    val suggestions = remember(fetched, starters) { ((fetched ?: emptyList()) + starters).distinctBy { it.text }.take(3) }

    Column(
        // Scrolls: on a car display (480 dp tall) the gate row and three suggestions do not fit
        // between the top bar and the composer, and the last ones were simply cut off.
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Top,
    ) {
        Spacer(Modifier.height(if (inCar) 20.dp else 36.dp))
        // The car home is glanceable and voice-first: big quick actions instead of the phone's
        // dense suggestion rows and prompt starters (CarHome.kt). Everything below stays the phone's.
        if (inCar) {
            CarQuickActions(session, onOpenSheet)
            return@Column
        }
        Text(
            tr("What would you like to do?"),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        if (suggestions.isNotEmpty()) {
            Spacer(Modifier.height(28.dp))
            Column(
                Modifier.widthIn(max = 300.dp).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(4.dp).background(Palette.Accent, CircleShape))
                    Spacer(Modifier.width(8.dp))
                    Text(tr("For now"), color = Palette.TextFaint, fontSize = 11.sp, modifier = Modifier.weight(1f))
                    if (loadingSuggestions) Text(tr("Reading recent activity"), color = Palette.TextGhost, fontSize = 10.sp, modifier = Modifier.shimmer())
                }
                PalGateRow(session)
                suggestions.forEachIndexed { i, suggestion ->
                    // Slots are keyed by position, not by text: when the fetched list lands the words
                    // crossfade inside the same row, nothing re-enters and the column keeps its height.
                    // The staggered entrance itself plays once per process (EntranceMemory), so a return
                    // from Settings does not replay it (owner: "jank on transition … empty chat").
                    var visible by remember(i) { mutableStateOf(!EntranceMemory.firstAppearance("hero-suggestion-$i")) }
                    LaunchedEffect(i) {
                        delay(60L + i * 45)
                        visible = true
                    }
                    AnimatedVisibility(
                        visible = visible,
                        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + slideInVertically(Motion.enterTween(220)) { it / 4 }),
                    ) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                // pressable before the paint — see Motion.pressable.
                                .pressable(onLongClick = {
                                    draft.setTextAndPlaceCursorAtEnd(suggestion.text)
                                    Haptics.tick()
                                }) {
                                    Haptics.tick()
                                    draft.setTextAndPlaceCursorAtEnd(suggestion.text)
                                }
                                .heightIn(min = 44.dp)
                                .padding(horizontal = 16.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            StrokeIcon(Glyph.Plus, Palette.TextFaint, 16.dp)
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                androidx.compose.animation.Crossfade(
                                    targetState = suggestion.text,
                                    animationSpec = Motion.specOrSnap(androidx.compose.animation.core.tween(200)),
                                    label = "suggestion-words",
                                ) { words ->
                                    Text(
                                        words,
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                // A fixed 16 dp second line — loading sweep, reason, or nothing — so the
                                // fetched list never changes the row's height.
                                Box(Modifier.fillMaxWidth().height(16.dp), contentAlignment = Alignment.CenterStart) {
                                    if (loadingSuggestions) LoadingLine(.45f)
                                    else if (!suggestion.reason.isNullOrBlank()) Text(
                                        suggestion.reason,
                                        fontSize = 12.sp, lineHeight = 16.sp, color = Palette.TextFaint,
                                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------ approval dock

internal fun describeApproval(approval: Approval): Pair<String, String?> {
    val params = approval.params
    val method = approval.method
    val network = params["networkApprovalContext"] as? kotlinx.serialization.json.JsonObject
    return when {
        // An MCP server asking for consent or input; codex's own MCP tool-call
        // approvals arrive this way too (`_meta.codex_approval_kind`).
        method == "mcpServer/elicitation/request" -> {
            val meta = params["_meta"] as? kotlinx.serialization.json.JsonObject
            val tool = meta?.str("tool_title")
            val server = params.str("serverName")
            val source = if (tool != null && server != null) "$server · $tool" else tool ?: server
            val url = if (params.str("mode") == "url") params.str("url") else null
            val title = when {
                meta?.str("codex_approval_kind") == "mcp_tool_call" -> "Allow a tool call"
                url != null -> "Open a sign-in page"
                else -> "Confirm a request"
            }
            title to listOfNotNull(params.str("message"), source, url).joinToString("\n").ifEmpty { null }
        }
        // A managed-network approval names a host, not a command.
        network?.str("host") != null && params.str("command") == null ->
            "Allow network access" to listOfNotNull(network?.str("protocol"), network?.str("host")).joinToString(" ")
        method.contains("commandExecution") && params.str("kind") == "writeStdin" ->
            "Type into a terminal" to stripShellWrapper(params.str("command") ?: "")
        method == "hermes/approval" || method.contains("commandExecution") || method.contains("execCommand") ->
            "Run a command" to stripShellWrapper(params.str("command") ?: "")
        method.contains("fileChange") || method.contains("applyPatch") -> {
            val paths = (params["changes"] as? kotlinx.serialization.json.JsonArray)
                ?.mapNotNull { (it as? kotlinx.serialization.json.JsonObject)?.str("path") }
                ?.joinToString("\n")
            "Edit files" to (paths?.ifEmpty { null } ?: params.str("grantRoot"))
        }
        method.contains("plan") -> "Approve the plan" to (params.str("plan") ?: params.str("reason"))
        method.contains("permissions") -> {
            // What the request asks for, one grant per line (codex RequestPermissionProfile).
            val profile = params["permissions"] as? kotlinx.serialization.json.JsonObject
            val fs = profile?.get("fileSystem") as? kotlinx.serialization.json.JsonObject
            fun paths(key: String) = (fs?.get(key) as? kotlinx.serialization.json.JsonArray)
                ?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content } ?: emptyList()
            val wantsNetwork = (profile?.get("network") as? kotlinx.serialization.json.JsonObject)?.bool("enabled") == true
            val lines = listOfNotNull(params.str("reason"), if (wantsNetwork) "network access" else null) +
                paths("write").map { "write $it" } + paths("read").map { "read $it" }
            "Grant a permission" to lines.joinToString("\n").ifEmpty { null }
        }
        else -> "Approve an action" to approval.method
    }
}

/** A pending approval rendered as the next transcript decision. */
@Composable
private fun ApprovalControlDock(session: HelmSession) {
    val relevant = session.approvals.filter { it.belongsTo(session.chat.threadId) }
    val approval = relevant.firstOrNull()

    LaunchedEffect(approval?.id) {
        if (approval != null) Haptics.approval()
    }

    AnimatedVisibility(
        visible = approval != null,
        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + expandVertically(Motion.enterTween(240))),
        exit = Motion.exitOrNone(fadeOut(Motion.exitTween(120)) + shrinkVertically(Motion.exitTween(180))),
    ) {
        val current = approval ?: return@AnimatedVisibility
        val (verb, evidence) = describeApproval(current)
        var inspect by remember(current.id) { mutableStateOf(true) }
        val shape = RoundedCornerShape(14.dp)

        Column(
            Modifier
                .fillMaxWidth()
                .padding(vertical = 10.dp)
                .background(MaterialTheme.colorScheme.surfaceContainer, shape)
                .padding(horizontal = 12.dp, vertical = 12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StrokeIcon(Glyph.Shield, MaterialTheme.colorScheme.onSurfaceVariant, 19.dp)
                Spacer(Modifier.width(9.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        if (relevant.size > 1) {
                            tr("Approve this action?") + " · ${relevant.size}"
                        } else tr("Approve this action?"),
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Text(
                        tr(verb),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (!evidence.isNullOrBlank()) {
                    // The same affordance TurnView animates; it used to snap
                    // here and turn there.
                    val evidenceArrow = animateFloatAsState(
                        if (inspect) 270f else 90f,
                        Motion.specOrSnap(tween(170)),
                        label = "evidence-arrow",
                    )
                    Box(Modifier.size(36.dp).pressable { inspect = !inspect }, contentAlignment = Alignment.Center) {
                        StrokeIcon(
                            Glyph.ChevronRight,
                            MaterialTheme.colorScheme.onSurfaceVariant,
                            16.dp,
                            Modifier.graphicsLayer { rotationZ = evidenceArrow.value },
                        )
                    }
                }
            }
            AnimatedVisibility(
                visible = inspect && !evidence.isNullOrBlank(),
                enter = Motion.enterOrNone(fadeIn(Motion.enterTween(150)) + expandVertically(Motion.enterTween(210))),
                exit = Motion.exitOrNone(fadeOut(Motion.exitTween(100)) + shrinkVertically(Motion.exitTween(170))),
            ) {
                Text(
                    evidence ?: "",
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontFamily = Fonts.mono(),
                        lineHeight = 18.sp,
                    ),
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 8.dp, end = 4.dp)
                        .background(MaterialTheme.colorScheme.surfaceContainerLow, RoundedCornerShape(10.dp))
                        .padding(horizontal = 12.dp, vertical = 10.dp)
                        .heightIn(max = 150.dp)
                        .verticalScroll(rememberScrollState()),
                )
            }
            // The card stays until the helm takes the decision: "Sending…" while it is on the
            // wire, and the reason (buttons live again, so a tap retries) when it did not land.
            val sending = session.decidingApprovals.containsKey(current.id)
            val failure = session.approvalErrors[current.id]
            if (sending) {
                Text(
                    tr("Sending…"),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 9.dp),
                )
            } else if (failure != null) {
                Text(
                    failure,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(top = 9.dp),
                )
            }
            Spacer(Modifier.height(11.dp))
            Row(
                horizontalArrangement = Arrangement.spacedBy(9.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                DockButton(
                    "Deny",
                    color = MaterialTheme.colorScheme.onSurface,
                    container = Color.Transparent,
                    outlined = true,
                    modifier = Modifier.weight(1f),
                    enabled = !sending,
                ) {
                    Haptics.decide()
                    session.decide(current, Verdict.Deny)
                }
                DockButton(
                    "Session",
                    color = MaterialTheme.colorScheme.onSurface,
                    container = Color.Transparent,
                    outlined = true,
                    modifier = Modifier.weight(1f),
                    enabled = !sending,
                ) {
                    Haptics.decide()
                    session.decide(current, Verdict.Session)
                }
                DockButton(
                    "Allow once",
                    color = MaterialTheme.colorScheme.surface,
                    container = MaterialTheme.colorScheme.onSurface,
                    outlined = false,
                    modifier = Modifier.weight(1.35f),
                    enabled = !sending,
                ) {
                    Haptics.decide()
                    session.decide(current, Verdict.Once)
                }
            }
        }
    }
}

// ------------------------------------------------------------- clarify dock

/**
 * The agent asking the human a question mid-run. Choices begin unselected and
 * occupy a full row so the consequence text remains readable. Single-select
 * answers send on tap; multi-select gathers toggles behind one send.
 */
@Composable
private fun ClarifyControlDock(session: HelmSession) {
    val relevant = session.clarifies.filter { it.belongsTo(session.chat.threadId) }
    val clarify = relevant.firstOrNull()

    LaunchedEffect(clarify?.id) {
        if (clarify != null) Haptics.approval()
    }

    AnimatedVisibility(
        visible = clarify != null,
        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + expandVertically(Motion.enterTween(240))),
        exit = Motion.exitOrNone(fadeOut(Motion.exitTween(120)) + shrinkVertically(Motion.exitTween(180))),
    ) {
        val current = clarify ?: return@AnimatedVisibility
        val shape = RoundedCornerShape(14.dp)
        var busy by remember(current.id) { mutableStateOf(false) }
        var replyError by remember(current.id) { mutableStateOf<String?>(null) }
        val photoIds = remember(current.id) { androidx.compose.runtime.mutableStateListOf<String>() }
        val photos = session.pendingAttachments.filter { it.id in photoIds }
        val pickerScope = rememberCoroutineScope()
        DisposableEffect(current.id) {
            onDispose { photoIds.toList().forEach { session.removeAttachment(it) } }
        }
        val picked = remember(current.id) { androidx.compose.runtime.mutableStateListOf<String>() }
        val custom = remember(current.id) { TextFieldState() }
        fun pickPhoto(camera: Boolean) {
            if (busy) return
            val epoch = session.conversation
            val receive: (online.luchik.helm.FilePickResult) -> Unit = { result ->
                pickerScope.launch {
                    if (session.conversation == epoch && session.clarifies.any { it.id == current.id }) {
                        session.attachFiles(result, epoch) { ids -> photoIds.addAll(ids) }
                        if (result.errors.isNotEmpty()) replyError = result.errors.joinToString("\n")
                    }
                }
            }
            if (camera) Media.takePhoto(receive) else Media.pickImages(receive)
        }

        fun submit(answer: String) {
            if (busy || (answer.isBlank() && photos.isEmpty())) return
            busy = true
            replyError = null
            Haptics.decide()
            session.answerClarify(current, answer, photos) { error -> busy = false; replyError = error }
        }

        Column(
            Modifier
                .fillMaxWidth()
                .padding(vertical = 10.dp)
                .background(MaterialTheme.colorScheme.surfaceContainer, shape)
                .padding(horizontal = 12.dp, vertical = 12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StrokeIcon(Glyph.Bulb, MaterialTheme.colorScheme.onSurfaceVariant, 19.dp)
                Spacer(Modifier.width(9.dp))
                Text(
                        if (relevant.size > 1) {
                            "The agent asks · ${relevant.size} waiting"
                        } else "The agent asks",
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                // The question's short label (AskUserQuestion `header`), when the helm sends one.
                current.header?.let { header ->
                    Spacer(Modifier.width(8.dp))
                    Text(
                        header,
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .widthIn(max = 160.dp)
                            .ring(RoundedCornerShape(999.dp), MaterialTheme.colorScheme.outlineVariant)
                            .padding(horizontal = 8.dp, vertical = 2.dp),
                    )
                }
            }
            Text(
                current.question,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
            )
            if (current.choices.isNotEmpty()) {
                Spacer(Modifier.height(10.dp))
                Column(
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    current.choices.forEach { choice ->
                        val selected = choice in picked
                        val rowShape = RoundedCornerShape(10.dp)
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .pressable {
                                    if (busy) return@pressable
                                    if (current.multiSelect) {
                                        if (selected) picked.remove(choice) else picked.add(choice)
                                    } else submit(choice)
                                }
                                .background(
                                    if (selected) MaterialTheme.colorScheme.surfaceContainerHigh else Color.Transparent,
                                    rowShape,
                                )
                                .ring(
                                    rowShape,
                                    if (selected) MaterialTheme.colorScheme.outline
                                    else MaterialTheme.colorScheme.outlineVariant,
                                )
                                .padding(horizontal = 13.dp, vertical = 11.dp),
                        ) {
                            Column {
                                Text(
                                    choice,
                                    style = MaterialTheme.typography.labelLarge,
                                    color = MaterialTheme.colorScheme.onSurface,
                                )
                                // What the option means (AskUserQuestion descriptions), under its label.
                                current.details[choice]?.let { detail ->
                                    Text(
                                        detail,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.padding(top = 3.dp),
                                    )
                                }
                            }
                        }
                    }
                }
                if (current.multiSelect) {
                    Spacer(Modifier.height(10.dp))
                    DockButton(
                        if (busy) "Sending…" else "Send answer",
                        color = MaterialTheme.colorScheme.surface,
                        container = MaterialTheme.colorScheme.onSurface,
                        outlined = false,
                        modifier = Modifier.fillMaxWidth(),
                    ) { submit(picked.joinToString(", ")) }
                }
            }
            Spacer(Modifier.height(10.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                DockButton("Photos", MaterialTheme.colorScheme.onSurfaceVariant, Color.Transparent, true, enabled = !busy) { pickPhoto(false) }
                DockButton("Camera", MaterialTheme.colorScheme.onSurfaceVariant, Color.Transparent, true, enabled = !busy) { pickPhoto(true) }
            }
            photos.forEach { photo ->
                Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (photo.path != null) RemoteImage(session.client, photo.path, Modifier.size(40.dp), zoomable = true)
                    Column(Modifier.weight(1f).padding(horizontal = 8.dp)) {
                        Text(photo.name, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelMedium)
                        Text(photo.error ?: if (photo.path == null) "Uploading…" else "Ready", style = MaterialTheme.typography.labelSmall)
                    }
                    if (photo.error != null) TextButton(onClick = { session.retryAttachment(photo.id) }, enabled = !busy) { Text("Retry") }
                    TextButton(onClick = { session.removeAttachment(photo.id); photoIds.remove(photo.id) }, enabled = !busy) { Text("Remove") }
                }
            }
            replyError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            Spacer(Modifier.height(10.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                val fieldShape = RoundedCornerShape(18.dp)
                Box(
                    Modifier
                        .weight(1f)
                        .background(MaterialTheme.colorScheme.surfaceContainerLow, fieldShape)
                        .ring(fieldShape, MaterialTheme.colorScheme.outlineVariant)
                        .heightIn(min = 48.dp)
                        .padding(horizontal = 12.dp, vertical = 12.dp),
                ) {
                    if (custom.text.isEmpty()) {
                        Text(
                            "Answer in your own words…",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    BasicTextField(
                        state = custom,
                        enabled = !busy,
                        lineLimits = TextFieldLineLimits.MultiLine(1, 3),
                        textStyle = MaterialTheme.typography.bodyMedium.copy(
                            color = MaterialTheme.colorScheme.onSurface,
                        ),
                        cursorBrush = SolidColor(MaterialTheme.colorScheme.onSurface),
                        modifier = Modifier.fillMaxWidth()
                            .semantics { contentDescription = "Clarify answer" },
                    )
                }
                Spacer(Modifier.width(9.dp))
                DockButton(
                    if (busy) "Sending…" else "Send",
                    color = MaterialTheme.colorScheme.surface,
                    container = MaterialTheme.colorScheme.onSurface,
                    outlined = false,
                    enabled = !busy && (custom.text.isNotBlank() || photos.isNotEmpty()) &&
                        photos.all { it.path != null && it.error == null },
                ) { submit(custom.text.toString()) }
            }
        }
    }
}

@Composable
private fun DockButton(
    label: String,
    color: Color,
    container: Color,
    outlined: Boolean,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(10.dp)
    Box(
        modifier
            .heightIn(min = 48.dp)
            .widthIn(min = 64.dp)
            // pressable before the paint — see Motion.pressable.
            .pressable(scaleTo = 0.96f, enabled = enabled) { onClick() }
            .background(container, shape)
            .then(if (outlined) Modifier.ring(shape, MaterialTheme.colorScheme.outline) else Modifier)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(tr(label), style = MaterialTheme.typography.labelLarge, color = if (enabled) color else color.copy(alpha = 0.45f))
    }
}

// ------------------------------------------------------------------- strip

/** The session levers, one quiet row above the composer. */
@Composable
private fun StripRow(session: HelmSession, onOpenSheet: (SheetKind) -> Unit) {
    val chat = session.chat
    val mode = modeById(session.modeId)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp)
            .padding(bottom = 4.dp),
    ) {
        StripChip(
            modelLabel(chat.routeLabel?.takeIf { it.isNotBlank() } ?: session.model?.label ?: "default"),
            modifier = Modifier.weight(1f, fill = false),
        ) { onOpenSheet(SheetKind.Models) }
        Dot()
        StripChip("${mode.glyph} ${mode.label}") { onOpenSheet(SheetKind.Mode) }
        Spacer(Modifier.weight(0.01f))
        val usage = chat.usage
        val left = if (usage?.totalTokens != null && usage.contextWindow != null && usage.contextWindow > 0) {
            contextLeft(usage.totalTokens, usage.contextWindow)
        } else null
        when {
            left != null -> ContextRing(left)
            usage?.totalTokens != null -> Text(
                "${compact(usage.totalTokens)} tok",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun Dot() {
    Text(
        "·",
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.outline,
        modifier = Modifier.padding(horizontal = 2.dp),
    )
}

@Composable
private fun StripChip(
    text: String,
    tint: Color = MaterialTheme.colorScheme.onSurfaceVariant,
    modifier: Modifier = Modifier,
    onTap: () -> Unit,
) {
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        color = tint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .pressable { onTap() }
            .padding(horizontal = 6.dp, vertical = 6.dp),
    )
}

@Composable
private fun ContextRing(left: Int) {
    // Roll to the new value — dashboard ticker grammar, no overshoot.
    //
    // A count-up genuinely has to recompose: the digits are text and the arc's
    // sweep is derived from them. But it only has to recompose when the
    // *integer* moves, not on every frame of the spring — derivedStateOf turns
    // ~60 recompositions per roll into one per digit crossed.
    val shown = if (Motion.reduced) left else {
        val animated = animateFloatAsState(
            targetValue = left.toFloat(),
            animationSpec = androidx.compose.animation.core.spring(1f, 300f),
            label = "ring-count",
        )
        val steps = remember { derivedStateOf { animated.value.toInt() } }
        steps.value
    }
    val tone = MaterialTheme.colorScheme.onSurfaceVariant
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
        Canvas(Modifier.size(13.dp)) {
            val stroke = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round)
            drawCircle(Palette.Outline, style = stroke)
            drawArc(
                color = tone.copy(alpha = 0.8f),
                startAngle = -90f,
                sweepAngle = 360f * shown / 100f,
                useCenter = false,
                style = stroke,
            )
        }
        Text(
            "$shown%",
            style = MaterialTheme.typography.labelSmall,
            color = tone.copy(alpha = 0.85f),
        )
    }
}

// ---------------------------------------------------------------- composer

private enum class ComposerAction { Mic, Voice, Send, TerminalSend, Queue, Steer, Stop, SendRecording }


// ------------------------------------------------------------- / palette

/** One row of the `/` palette. */
private data class PaletteRow(
    val label: String,
    val hint: String,
    val glyph: Glyph,
    val group: String,
    val run: () -> Unit,
)

/**
 * The `/` palette: every generation command, sheet and gateway skill in one
 * filtered list. The commands existed but were undiscoverable — `/img`, `/tts`,
 * `/video` and `!shell` only worked if you already knew they were there, and the
 * 91 gateway skills were invisible from the app entirely.
 *
 * Opens on a leading slash. The first token filters; anything after it is
 * carried through as the prompt, so `/codex fix the build` picks the codex
 * skill and sends "fix the build" with it.
 */
@Composable
private fun CommandPalette(
    session: HelmSession,
    token: String,
    rest: String,
    onCommand: (String) -> Unit,
    onSheet: (SheetKind) -> Unit,
    onSkill: (Skill) -> Unit,
) {
    val q = token.trim().lowercase()

    // `rest` is a key because every skill row's callback carries the current
    // arguments. Without it, editing only the text after the first space left
    // the remembered row wired to an older prompt.
    val rows = remember(q, rest, session.skills) {
        buildList {
            for ((name, hint, glyph) in listOf(
                Triple("/img", "Generate an image", Glyph.Camera),
                Triple("/tts", "Speak text aloud", Glyph.Speaker),
                Triple("/video", "Generate a video", Glyph.Play),
            )) {
                if (q.isEmpty() || name.drop(1).startsWith(q) || hint.lowercase().contains(q)) {
                    add(PaletteRow(name, hint, glyph, "command") { onCommand(name) })
                }
            }
            for ((label, hint, pair) in listOf(
                Triple("settings", "Helm, engine and app settings", SheetKind.Settings to Glyph.Gear),
                Triple("model", "Pick the engine or model", SheetKind.Models to Glyph.Fork),
                Triple("mode", "Read, ask, auto or full", SheetKind.Mode to Glyph.Shield),
                Triple("home", "The house — lights, curtains, sensors", SheetKind.Home to Glyph.Home),
                Triple("calls", "Call history and reflections", SheetKind.Calls to Glyph.Threads),
            )) {
                if (q.isEmpty() || label.startsWith(q) || hint.lowercase().contains(q)) {
                    add(PaletteRow(label, hint, pair.second, "open") { onSheet(pair.first) })
                }
            }
            // Rank, don't just filter. A bare substring match puts every
            // "Delegate coding to…" skill above `palgate` when you type
            // "gate" — the word is buried inside "delegate". Name matches
            // outrank category, which outranks a hit in the prose.
            val scored = session.skills.mapNotNull { skill ->
                val name = skill.name.lowercase()
                val rank = when {
                    q.isEmpty() -> 0
                    name.startsWith(q) -> 0
                    name.contains(q) -> 1
                    skill.category.lowercase().contains(q) -> 2
                    skill.description.lowercase().contains(q) -> 3
                    else -> return@mapNotNull null
                }
                rank to skill
            }.sortedWith(compareBy({ it.first }, { it.second.name }))
            for ((_, skill) in scored) {
                add(
                    PaletteRow(skill.name, skill.description, Glyph.Steer, skill.category) {
                        onSkill(skill)
                    },
                )
            }
        }
    }

    if (rows.isEmpty()) return
    val shape = RoundedCornerShape(18.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp)
            .background(Palette.Surface, shape)
            .heightIn(max = 264.dp),
    ) {
        LazyColumn(Modifier.fillMaxWidth()) {
            items(rows.size, key = { "${rows[it].group}/${rows[it].label}" }) { i ->
                val row = rows[i]
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .pressable { row.run() }
                        .padding(horizontal = 13.dp, vertical = 9.dp)
                        .semantics { contentDescription = "Command ${row.label}" },
                ) {
                    StrokeIcon(row.glyph, MaterialTheme.colorScheme.onSurfaceVariant, 14.dp)
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            row.label,
                            style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                        )
                        if (row.hint.isNotBlank()) {
                            Text(
                                row.hint,
                                fontSize = 11.sp,
                                color = Palette.TextFaint,
                                maxLines = 1,
                            )
                        }
                    }
                    Spacer(Modifier.width(8.dp))
                    Text(
                        row.group,
                        fontSize = 9.5.sp,
                        color = Palette.TextGhost,
                        fontFamily = Fonts.mono(),
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

@Composable
private fun TillerComposer(
    session: HelmSession,
    draft: TextFieldState,
    onOpenSheet: (SheetKind) -> Unit,
) {
    val chat = session.chat
    val running = chat.running
    val scope = rememberCoroutineScope()
    val keyboard = LocalSoftwareKeyboardController.current

    var recording by remember { mutableStateOf(false) }
    var recordSeconds by remember { mutableIntStateOf(0) }
    var transcribing by remember { mutableStateOf(false) }
    var transcriptionJob by remember { mutableStateOf<kotlinx.coroutines.Job?>(null) }
    var mediaError by remember { mutableStateOf<String?>(null) }
    var attachmentMenu by remember { mutableStateOf(false) }
    val mediaInterruption = online.luchik.helm.MediaLifecycle.interruptions
    LaunchedEffect(mediaInterruption, session.conversation) {
        if (recording) {
            Media.stopRecording()
            recording = false
            mediaError = "Recording cancelled. Audio was not sent."
        }
    }
    // Transient composer chrome does not follow the operator to another thread.
    LaunchedEffect(session.conversation) {
        transcriptionJob?.cancel()
        transcriptionJob = null
        transcribing = false
        mediaError = null
        attachmentMenu = false
    }
    val attachmentRotation = animateFloatAsState(
        if (attachmentMenu) 45f else 0f,
        animationSpec = Motion.enterTween(160), label = "attachment-trigger",
    )
    DisposableEffect(Unit) {
        onDispose { if (recording) Media.stopRecording() }
    }
    LaunchedEffect(recording) {
        recordSeconds = 0
        while (recording) {
            delay(1_000)
            recordSeconds += 1
            if (recordSeconds >= 120) {
                Media.stopRecording()
                recording = false
                mediaError = "Recording reached the two-minute limit. Audio was not sent."
            }
        }
    }

    val hasAttachments = session.pendingAttachments.isNotEmpty()
    val hasDraft = draft.text.isNotBlank() || hasAttachments
    val voiceState by VoicePresentation.state.collectAsState()
    val voiceStarting by VoiceCall.starting.collectAsState()
    val voiceIdle = !recording && !transcribing && (voiceState.active || voiceStarting || VoiceCall.allowed(session))
    // Recording mid-run steers it: the transcript goes straight in (Transcription.kt).
    val recordingSteersRun = recordingSteers(running, chat.readOnly, hasAttachments)
    val action = when {
        recording -> ComposerAction.SendRecording
        hasAttachments -> ComposerAction.Send
        chat.readOnly && draft.text.isNotBlank() && chat.terminal?.available == true -> ComposerAction.TerminalSend
        chat.readOnly && draft.text.isNotBlank() -> ComposerAction.Queue
        // A watched terminal has no standalone stop operation in the current
        // protocol. Keep recording available, and only expose interruption as
        // the existing interrupt-and-steer transaction once there is text.
        chat.readOnly -> ComposerAction.Mic
        running && hasDraft -> ComposerAction.Steer
        running -> ComposerAction.Stop
        hasDraft -> ComposerAction.Send
        // An idle composer offers live voice; dictation moves next to attach.
        voiceIdle -> ComposerAction.Voice
        else -> ComposerAction.Mic
    }
    // State, not `by`. Read via `by` this recomposed the entire composer —
    // pill, text field, strip and action circle — on every frame of the 180ms
    // tween, which is triggered by the same edits that are already the app's
    // hottest recomposition path.

    // Pond punctuation: the send/steer moment splashes off the action circle.
    var splashNonce by remember { mutableIntStateOf(0) }

    // Typing shimmers the room's glow: one small lift per keystroke, stacking a little, gone within a second.
    LaunchedEffect(draft) {
        androidx.compose.runtime.snapshotFlow { draft.text.length }.drop(1).collect { online.luchik.helm.ui.fx.Glow.tick() }
    }

    fun submitText() {
        val text = draft.text.toString().trim()
        if (text.isEmpty() && !hasAttachments) return
        if (session.attachmentSending) return
        online.luchik.helm.ui.fx.Glow.pulse(1f)
        if (hasAttachments) {
            // A failed/rejected upload or send must not erase the human's draft.
            session.send(text, onAccepted = {
                if (draft.text.toString().trim() == text) draft.clearText()
            })
            return
        }
        keyboard?.hide()
        Haptics.send()
        splashNonce++
        val slash = studioSlashRe.find(text)
        when {
            chat.readOnly -> {
                session.send(text, onAccepted = { draft.clearText() })
                return
            }
            text.startsWith("!") && text.length > 1 -> session.execShell(text.drop(1))
            // Intercepted locally, like `/img` and `!`: the phrase never reaches
            // the model. Deliberately before `running` so it also works mid-turn.
            musicPhraseRe.matches(text) -> onOpenSheet(SheetKind.Music)
            slash != null -> session.generate(
                when {
                    slash.groupValues[1].startsWith("v") -> "video"
                    slash.groupValues[1].startsWith("i") -> "image"
                    else -> "speech"
                },
                slash.groupValues[2],
            )
            running -> {
                session.steer(text, onAccepted = {
                    if (draft.text.toString().trim() == text) draft.clearText()
                })
                return
            }
            // Keep an unacknowledged send recoverable if Android kills the app.
            else -> {
                session.send(text, onAccepted = {
                    if (draft.text.toString().trim() == text) draft.clearText()
                })
                return
            }
        }
        draft.clearText()
    }

    // The send moment refracts the composer pill itself — a real ripple from
    // where the action circle sits (tier-0 rings still fire underneath).
    // `/` opens the palette: first token filters, the remainder rides along as
    // the prompt. Suppressed while recording — the composer is not a text field
    // then, and in read-only threads a slash is just queued text.
    val draftNow = draft.text.toString()
    val slashOpen = draftNow.startsWith("/") && !recording && !chat.readOnly && !hasAttachments
    if (slashOpen) {
        val body = draftNow.drop(1)
        val cut = body.indexOf(' ')
        val token = if (cut < 0) body else body.take(cut)
        val rest = if (cut < 0) "" else body.drop(cut + 1).trim()
        CommandPalette(
            session = session,
            token = token,
            rest = rest,
            onCommand = { name ->
                // Leave the cursor after the command so the prompt can be typed.
                draft.setTextAndPlaceCursorAtEnd("$name ${rest}".trimEnd() + " ")
            },
            onSheet = { kind ->
                draft.clearText()
                onOpenSheet(kind)
            },
            onSkill = { skill ->
                Haptics.send()
                splashNonce++
                session.runSkill(skill, rest)
                draft.clearText()
            },
        )
    }

    // Origin ~ the action circle. It is a fraction, not a measured position,
    // because this layer changes height with the IME: navigationBarsPadding is
    // ~135px of it with the keyboard down and none with it up, which moves the
    // circle between 0.30 and 0.49 of the box. The wave is radial across a wide,
    // short layer, so x is what actually steers it and y barely reads.
    RippleReveal(
        trigger = splashNonce,
        origin = androidx.compose.ui.geometry.Offset(0.9f, 0.45f),
        spec = RippleSpec.Punctuation,
    ) {
    Column(
        Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .padding(horizontal = 12.dp)
            .padding(bottom = 10.dp),
    ) {
        mediaError?.let { message ->
            Row(Modifier.fillMaxWidth().padding(bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(tr(message), Modifier.weight(1f), color = Palette.TextFaint, fontSize = 12.sp)
                Box(Modifier.size(44.dp).semantics { contentDescription = "Dismiss recording error" }
                    .pressable { mediaError = null }, contentAlignment = Alignment.Center) {
                    StrokeIcon(Glyph.Close, Palette.TextFaint, 16.dp)
                }
            }
        }
        // --------------------------------------------------------- queued mail
        session.chat.queued.forEach { queued ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(bottom = 5.dp)
                    .background(MaterialTheme.colorScheme.surfaceContainerLow, RoundedCornerShape(10.dp))
                    .padding(start = 9.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                StrokeIcon(Glyph.Queue, MaterialTheme.colorScheme.onSurfaceVariant, 15.dp)
                Spacer(Modifier.width(7.dp))
                Text(
                    queued.text,
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Box(Modifier.size(28.dp).pressable { session.cancelQueued(queued.id) }, contentAlignment = Alignment.Center) {
                    StrokeIcon(Glyph.Close, MaterialTheme.colorScheme.onSurfaceVariant, 13.dp)
                }
            }
        }

        if (chat.readOnly) {
            val terminalAvailable = chat.terminal?.available == true
            val terminalLabel = chat.terminal?.label?.takeIf { it.isNotBlank() }
                ?: chat.terminal?.kind?.takeIf { it.isNotBlank() }
                ?: "Terminal"
            // Attached files ride along with "Send now" (owner 2026-09-20: any file to a live session).
            val showActions = terminalAvailable && (draft.text.isNotBlank() || hasAttachments)
            val showTakeover = chat.terminal?.takeover != null
            // No "<terminal> · live" line here: the strip and the rail already
            // mark a live thread (owner, 2026-09-19). The card appears only
            // when it changes what the composer does — the terminal is gone
            // and messages queue, a draft can be sent or steered, or the
            // session can be taken over.
            if (!terminalAvailable || showActions || showTakeover) Column(
                Modifier
                    .fillMaxWidth()
                    .padding(bottom = 7.dp)
                    .background(MaterialTheme.colorScheme.surfaceContainerLow, RoundedCornerShape(10.dp))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                if (!terminalAvailable) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(6.dp).background(MaterialTheme.colorScheme.outline, CircleShape))
                        Spacer(Modifier.width(7.dp))
                        Text(
                            if (showTakeover) "$terminalLabel · direct session"
                            else "Terminal unavailable · messages queue until it returns",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                if (showActions) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        DockButton(
                            label = "Send now",
                            color = MaterialTheme.colorScheme.surface,
                            container = MaterialTheme.colorScheme.onSurface,
                            outlined = false,
                            modifier = Modifier.weight(1f),
                        ) {
                            Haptics.send()
                            session.sendToTerminalNow(draft.text.toString(), attachments = session.pendingAttachments.toList()) { draft.clearText() }
                        }
                        if (!hasAttachments) DockButton(
                            label = "Interrupt & steer",
                            color = MaterialTheme.colorScheme.onSurface,
                            container = Color.Transparent,
                            outlined = true,
                            modifier = Modifier.weight(1f),
                        ) {
                            Haptics.stop()
                            session.interruptAndSteer(draft.text.toString()) { draft.clearText() }
                        }
                    }
                }
                if (showTakeover) {
                    DockButton(
                        label = "Take control",
                        color = MaterialTheme.colorScheme.onSurface,
                        container = Color.Transparent,
                        outlined = true,
                        modifier = Modifier.fillMaxWidth(),
                    ) { session.takeOverClaude() }
                }
            }
        }

        // ----------------------------------------------- pending attachments
        if (hasAttachments) {
        Text(
            "Attachments are uploaded to your agent. Image and audio understanding depend on the selected model and its tools.",
            Modifier.padding(bottom = 6.dp), fontSize = 11.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        session.pendingAttachments.forEach { attachment ->
            Row(
                Modifier
                    .padding(bottom = 6.dp)
                    .background(MaterialTheme.colorScheme.surfaceContainerLow, RoundedCornerShape(14.dp))
                    .padding(start = 6.dp, top = 6.dp, bottom = 6.dp, end = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (attachment.isImage && attachment.path != null) {
                    RemoteImage(session.client, attachment.path, Modifier.size(40.dp), zoomable = true)
                } else {
                    StrokeIcon(Glyph.Plus, MaterialTheme.colorScheme.onSurfaceVariant, 20.dp)
                }
                Spacer(Modifier.width(9.dp))
                Column(Modifier.widthIn(max = 200.dp)) {
                Text(
                    attachment.name,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                Text(
                    when {
                        attachment.error != null -> attachment.error
                        attachment.path == null -> "Uploading…"
                        session.attachmentSending -> "Sending…"
                        else -> "Ready · " + ((attachment.size + 1023) / 1024) + " KiB"
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                }
                if (attachment.error != null) {
                    Box(Modifier.size(44.dp).semantics { contentDescription = "Retry attachment " + attachment.name }
                        .pressable { session.retryAttachment(attachment.id) }, contentAlignment = Alignment.Center) {
                        Text(tr("Retry"), style = MaterialTheme.typography.labelSmall)
                    }
                }
                Box(Modifier.size(44.dp).semantics { contentDescription = "Remove attachment " + attachment.name }
                    .pressable { if (!session.attachmentSending) session.removeAttachment(attachment.id) }, contentAlignment = Alignment.Center) {
                    StrokeIcon(Glyph.Close, MaterialTheme.colorScheme.onSurfaceVariant, 13.dp)
                }
            }
        }
        }
        }

        // ------------------------------------------------------- the pill
        Row(
            verticalAlignment = Alignment.Bottom,
            modifier = Modifier
                .fillMaxWidth()
                .background(MaterialTheme.colorScheme.surfaceContainerLow, RoundedCornerShape(24.dp))
                .padding(horizontal = 2.dp, vertical = 2.dp),
        ) {
            // leading: attach / busy / discard-recording, plus dictation whenever
            // the trailing circle is not itself the recorder — with files pending
            // or mid-run too, so a spoken steer or caption lands in the draft.
            if (action != ComposerAction.Mic && action != ComposerAction.SendRecording) {
                Box(
                    Modifier.size(44.dp)
                        .semantics { contentDescription = "Record voice" }
                        .pressable {
                            mediaError = null
                            recording = Media.startRecording()
                            if (recording) Haptics.tick()
                            else mediaError = "Recording did not start. Check microphone permission, then tap Record again."
                        },
                    contentAlignment = Alignment.Center,
                ) { StrokeIcon(Glyph.Mic, MaterialTheme.colorScheme.onSurfaceVariant, 17.dp) }
            }
            Box(Modifier.size(44.dp), contentAlignment = Alignment.Center) {
                AnimatedContent(
                    targetState = when {
                        session.uploading || transcribing -> "busy"
                        recording -> "cancel"
                        else -> "attach"
                    },
                    transitionSpec = {
                        Motion.contentOrNone(
                            (fadeIn(Motion.enterTween(140)) + scaleIn(Motion.enterTween(160), initialScale = 0.82f))
                                .togetherWith(fadeOut(Motion.exitTween(100)) + scaleOut(Motion.exitTween(120), targetScale = 0.82f)),
                        )
                    },
                    label = "composer-leading",
                ) { state ->
                    val carMenu = LocalCarPicker.current
                    val inCar = LocalSheetHost.current == SheetHost.Car
                    when (state) {
                        "busy" -> RunSpinner()
                        "cancel" -> Box(
                            Modifier.size(44.dp)
                                .semantics { contentDescription = tr("Cancel recording") }
                                .pressable {
                                    Media.stopRecording()
                                    recording = false
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            StrokeIcon(Glyph.Close, MaterialTheme.colorScheme.onSurface, 16.dp)
                        }
                        else -> Box(
                            Modifier.size(44.dp)
                                .semantics { contentDescription = tr("Add attachment") }
                                .pressable {
                                    // The car display rejects popup windows (see
                                    // SheetHost): the attachment choices open as a
                                    // hosted TillerSheet page there instead.
                                    if (inCar) {
                                        carMenu.open(CarPickerSpec(
                                            tr("Add to your message"),
                                            listOf(
                                                CarPickerOption("files", tr("Files"), tr("Select multiple files"), Glyph.Folder),
                                                CarPickerOption("photos", tr("Photos"), tr("Select multiple photos"), Glyph.Camera),
                                                CarPickerOption("camera", tr("Camera"), tr("Take a photo"), Glyph.Camera),
                                            ),
                                            onPick = { id ->
                                                when (id) {
                                                    "files" -> Media.pickFiles(session.attachmentReceiver())
                                                    "photos" -> Media.pickImages(session.attachmentReceiver())
                                                    "camera" -> Media.takePhoto(session.attachmentReceiver())
                                                }
                                            },
                                        ))
                                    } else attachmentMenu = true
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            StrokeIcon(Glyph.Plus, MaterialTheme.colorScheme.onSurfaceVariant, 17.dp,
                                Modifier.graphicsLayer { rotationZ = if (Motion.reduced) 0f else attachmentRotation.value })
                            if (!inCar) DropdownMenu(
                                expanded = attachmentMenu,
                                onDismissRequest = { attachmentMenu = false },
                                shape = RoundedCornerShape(20.dp),
                                containerColor = Palette.Raised,
                                tonalElevation = 0.dp,
                                modifier = Modifier.widthIn(min = 264.dp, max = 320.dp),
                            ) {
                                Text(tr("Add to your message"), style = MaterialTheme.typography.labelMedium,
                                    color = Palette.TextFaint, modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp))
                                DropdownMenuItem(
                                    leadingIcon = { StrokeIcon(Glyph.Folder, Palette.TextDim, 22.dp) },
                                    text = { Column {
                                        Text(tr("Files"), style = MaterialTheme.typography.bodyLarge)
                                        Text(tr("Select multiple files"), style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                                    } }, onClick = {
                                    attachmentMenu = false
                                    Media.pickFiles(session.attachmentReceiver())
                                })
                                DropdownMenuItem(
                                    leadingIcon = { StrokeIcon(Glyph.Camera, Palette.TextDim, 22.dp) },
                                    text = { Column {
                                        Text(tr("Photos"), style = MaterialTheme.typography.bodyLarge)
                                        Text(tr("Select multiple photos"), style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                                    } }, onClick = {
                                    attachmentMenu = false
                                    Media.pickImages(session.attachmentReceiver())
                                })
                                DropdownMenuItem(
                                    leadingIcon = { StrokeIcon(Glyph.Camera, Palette.TextDim, 22.dp) },
                                    text = { Column {
                                        Text(tr("Camera"), style = MaterialTheme.typography.bodyLarge)
                                        Text(tr("Take a photo"), style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                                    } }, onClick = {
                                    attachmentMenu = false
                                    Media.takePhoto(session.attachmentReceiver())
                                })
                                Text(tr("Up to 20 files · 25 MiB each · 50 MiB total"),
                                    style = MaterialTheme.typography.bodySmall, color = Palette.TextGhost,
                                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp))
                            }
                        }
                    }
                }
            }

            // middle: input, or the recording readout
            Box(Modifier.weight(1f).padding(horizontal = 6.dp, vertical = 10.dp)) {
                AnimatedContent(
                    targetState = recording,
                    transitionSpec = {
                        Motion.contentOrNone(
                            (fadeIn(Motion.enterTween(170)) + expandHorizontally(Motion.enterTween(220)))
                                .togetherWith(fadeOut(Motion.exitTween(110)) + shrinkHorizontally(Motion.exitTween(160))),
                        )
                    },
                    label = "recording-composer",
                ) { isRecording ->
                    if (isRecording) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            RecordingWaveform(Modifier.width(52.dp).height(24.dp))
                            Spacer(Modifier.width(10.dp))
                            Column {
                                Text(
                                    "${recordSeconds / 60}:${(recordSeconds % 60).toString().padStart(2, '0')}",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = MaterialTheme.colorScheme.onSurface,
                                )
                                Text(
                                    tr(if (recordingSteersRun) "Recording · tap to steer this run" else "Recording · tap arrow to transcribe"),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    } else {
                        Box {
                            if (draft.text.isEmpty()) {
                                Text(
                                    tr(when {
                                        chat.readOnly && chat.terminal?.available == true ->
                                            "Send to the live terminal…"
                                        chat.readOnly -> "Queue — terminal currently unavailable"
                                        running -> "Steer this run…"
                                        else -> "Ask anything…"
                                    }),
                                    style = MaterialTheme.typography.bodyLarge,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            BasicTextField(
                                state = draft,
                                enabled = true,
                                lineLimits = TextFieldLineLimits.MultiLine(1, 6),
                                // The keyboard's own send key is a real send.
                                // It used to be inert: submitText() was only
                                // reachable from the action circle, so tapping
                                // IME "send" dropped the message on the floor
                                // and never bumped splashNonce (no ripple, no
                                // rings). Same path, same punctuation, both ways.
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                onKeyboardAction = { submitText() },
                                textStyle = MaterialTheme.typography.bodyLarge.copy(
                                    color = MaterialTheme.colorScheme.onSurface,
                                ),
                                cursorBrush = SolidColor(MaterialTheme.colorScheme.onSurface),
                                modifier = Modifier.fillMaxWidth()
                                    .semantics { contentDescription = "Message" }
                                    .onPreviewKeyEvent { event ->
                                        // Desktop keyboard: Enter sends (Shift+Enter breaks the
                                        // line); Ctrl+V with files or a bitmap on the clipboard
                                        // attaches them and leaves text pastes alone.
                                        if (appPlatform() != "desktop" || event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                                        when {
                                            (event.key == Key.Enter || event.key == Key.NumPadEnter) && !event.isShiftPressed && !event.isCtrlPressed -> {
                                                submitText(); true
                                            }
                                            event.isCtrlPressed && event.key == Key.V -> {
                                                val clip = DesktopBridge.clipboardAttachments()
                                                if (clip != null && clip.files.isNotEmpty()) { session.attachFiles(clip); true } else false
                                            }
                                            else -> false
                                        }
                                    },
                            )
                        }
                    }
                }
            }

            // trailing: the one morphing action circle (+ stop beside steer)
            AnimatedVisibility(
                visible = action == ComposerAction.Steer,
                enter = Motion.enterOrNone(fadeIn(Motion.enterTween(140)) + scaleIn(Motion.enterTween(170), initialScale = 0.72f)),
                exit = Motion.exitOrNone(fadeOut(Motion.exitTween(90)) + scaleOut(Motion.exitTween(120), targetScale = 0.72f)),
            ) {
                Box(
                    Modifier.size(44.dp)
                        .semantics { contentDescription = "Stop run" }
                        .pressable {
                            Haptics.stop()
                            session.interrupt()
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    StrokeIcon(Glyph.Stop, MaterialTheme.colorScheme.onSurface, 17.dp)
                }
            }
            val actionColor = animateColorAsState(
                targetValue = when (action) {
                    ComposerAction.Mic, ComposerAction.Voice -> Color.Transparent
                    else -> MaterialTheme.colorScheme.onSurface
                },
                animationSpec = Motion.specOrSnap(tween(160)),
                label = "composer-action-color",
            )
            // The material changes shape; the glyph and 44dp hit target stay
            // stable. Read the spring in draw phase, not during composition.
            val actionRoundness = animateFloatAsState(
                targetValue = if (action == ComposerAction.Stop) 0.32f else 1f,
                animationSpec = Motion.specOrSnap(Motion.glide),
                label = "composer-action-shape",
            )
            Box(
                contentAlignment = Alignment.Center,
                // Order matters here, twice over.
                //
                // `pressable` comes before anything that paints, because it is
                // a graphicsLayer and a graphicsLayer only scales what is drawn
                // inside it. With `.background(...).pressable(...)` the action
                // disc stayed exactly 124x124px under the thumb while only the
                // 35px arrow shrank to 0.886 — measured on device. Now the
                // whole circle answers the press, which is the point.
                //
                // splash/sonar stay outside the press layer: their rings mark
                // where the *event* landed, and should not shrink with a
                // finger that arrives after it.
                modifier = Modifier
                    .size(44.dp)
                    .splash(splashNonce)
                    .sonar(recording)
                    .semantics {
                        contentDescription = when (action) {
                            ComposerAction.Voice -> if (voiceState.active) "Open live voice" else "Start live voice"
                            ComposerAction.Mic -> "Record voice"
                            ComposerAction.Stop -> "Stop run"
                            ComposerAction.SendRecording -> if (recordingSteersRun) "Steer with recording" else "Transcribe recording"
                            ComposerAction.TerminalSend -> "Send now to live terminal"
                            ComposerAction.Queue -> "Queue message"
                            ComposerAction.Steer -> "Steer run"
                            ComposerAction.Send -> "Send message"
                        }
                    }
                    .pressable(scaleTo = 0.9f) {
                        if (transcribing) return@pressable
                        when (action) {
                            ComposerAction.Stop -> {
                                Haptics.stop()
                                session.interrupt()
                            }
                            ComposerAction.Voice -> {
                                Haptics.tick()
                                VoiceCall.start(session, scope)
                            }
                            ComposerAction.Mic -> {
                                mediaError = null
                                recording = Media.startRecording()
                                if (recording) Haptics.tick()
                                else mediaError = "Recording did not start. Check microphone permission, then tap Record again."
                            }
                            ComposerAction.SendRecording -> {
                                recording = false
                                splashNonce++
                                val steerIntended = recordingSteersRun
                                val bytes = Media.stopRecording()
                                if (bytes != null) {
                                    transcribing = true
                                    val recordedConversation = session.conversation
                                    transcriptionJob = scope.launch {
                                      try {
                                        transcribeForConversation(recordedConversation, { session.conversation },
                                            { session.client.transcribe(bytes, online.luchik.helm.voice.recordingFilename(bytes, "mic"), session.sttModel.ifBlank { null }) }) { result ->
                                          result
                                            .onSuccess { heard ->
                                                val speech = online.luchik.helm.usableTranscription(heard)
                                                if (recordedConversation != session.conversation) return@onSuccess
                                                if (speech != null) {
                                                    val words = draftWithSpeech(draft.text.toString(), speech)
                                                    // The draft holds the words first, so a refused steer keeps them.
                                                    draft.setTextAndPlaceCursorAtEnd(words)
                                                    // Read the run now, not at the tap: transcription takes seconds.
                                                    val live = session.chat
                                                    when {
                                                        steerIntended && recordingSteers(live.running, live.readOnly, session.pendingAttachments.isNotEmpty()) -> {
                                                            mediaError = null
                                                            Haptics.send()
                                                            online.luchik.helm.ui.fx.Glow.pulse(1f)
                                                            session.steer(words, onAccepted = {
                                                                if (draft.text.toString().trim() == words) draft.clearText()
                                                            })
                                                        }
                                                        steerIntended && !live.running -> mediaError = "The run finished first. Review it, then tap Send."
                                                        else -> mediaError = "Transcription ready. Review it, then tap Send."
                                                    }
                                                } else mediaError = "No speech detected. Nothing was sent."
                                            }
                                            .onFailure { mediaError = it.message ?: "Transcription failed." }
                                        }
                                      } finally {
                                        if (recordedConversation == session.conversation) transcribing = false
                                      }
                                    }
                                } else mediaError = "No usable recording was captured. Record again."
                            }
                            ComposerAction.Send,
                            ComposerAction.TerminalSend,
                            ComposerAction.Queue,
                            ComposerAction.Steer -> submitText()
                        }
                    }
                    // Painted inside the press layer, so the disc compresses
                    // with the glyph. drawBehind rather than background(color)
                    // for the same reason the colour is held as State: the
                    // 160ms morph tween is a draw, not a recomposition.
                    .drawBehind {
                        val radius = size.minDimension * 0.5f * actionRoundness.value
                        drawRoundRect(actionColor.value, cornerRadius = CornerRadius(radius, radius))
                    },
            ) {
                AnimatedContent(
                    targetState = action,
                    transitionSpec = {
                        Motion.contentOrNone(
                            (fadeIn(Motion.enterTween(140)) + scaleIn(Motion.enterTween(170), initialScale = 0.72f))
                                .togetherWith(fadeOut(Motion.exitTween(90)) + scaleOut(Motion.exitTween(120), targetScale = 0.72f)),
                        )
                    },
                    label = "composer-action",
                ) { target ->
                    // Live voice is a glyph like every other action; the room's glow is the call's presence
                    // (owner, 2026-09-20: "remove orb").
                    StrokeIcon(
                        glyph = when (target) {
                            ComposerAction.Mic -> Glyph.Mic
                            ComposerAction.Voice -> Glyph.Waveform
                            ComposerAction.Stop -> Glyph.Stop
                            ComposerAction.Steer -> Glyph.Steer
                            ComposerAction.SendRecording -> if (recordingSteersRun) Glyph.Steer else Glyph.ArrowUp
                            ComposerAction.TerminalSend -> Glyph.Terminal
                            ComposerAction.Queue -> Glyph.Queue
                            else -> Glyph.ArrowUp
                        },
                        tint = when (target) {
                            ComposerAction.Mic, ComposerAction.Voice -> MaterialTheme.colorScheme.onSurfaceVariant
                            else -> MaterialTheme.colorScheme.surface
                        },
                        size = 18.dp,
                    )
                }
            }
        }
    }
    } // RippleReveal
}

@Composable
private fun RecordingWaveform(modifier: Modifier = Modifier) {
    if (Motion.reduced) {
        val tone = MaterialTheme.colorScheme.onSurface
        Canvas(modifier) {
            val bars = 7
            val gap = size.width / bars
            for (i in 0 until bars) {
                val h = size.height * 0.55f
                drawLine(
                    tone.copy(alpha = 0.7f),
                    Offset(gap * i + gap / 2, (size.height - h) / 2),
                    Offset(gap * i + gap / 2, (size.height + h) / 2),
                    strokeWidth = 3.dp.toPx(),
                    cap = StrokeCap.Round,
                )
            }
        }
        return
    }
    val transition = rememberInfiniteTransition(label = "recording-wave")
    val phases = List(7) { index ->
        transition.animateFloat(
            initialValue = 0.22f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                tween(420 + index * 35, delayMillis = index * 45),
                RepeatMode.Reverse,
            ),
            label = "recording-wave-$index",
        )
    }
    val tone = MaterialTheme.colorScheme.onSurface
    Canvas(modifier) {
        val gap = size.width / phases.size
        phases.forEachIndexed { index, state ->
            val h = size.height * state.value
            drawRoundRect(
                color = tone,
                topLeft = androidx.compose.ui.geometry.Offset(index * gap + gap * 0.28f, (size.height - h) / 2f),
                size = Size(gap * 0.44f, h),
                cornerRadius = CornerRadius(gap),
            )
        }
    }
}
