package online.luchik.helm.ui

import androidx.compose.foundation.background
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.unit.Dp
import online.luchik.helm.DesktopBridge
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.state.NoticeKind
import online.luchik.helm.state.Verdict
import online.luchik.helm.state.oneLine
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import dev.chrisbanes.haze.hazeSource
import androidx.compose.material3.rememberDrawerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import online.luchik.helm.state.DraftRecovery
import online.luchik.helm.state.ThreadDrafts
import online.luchik.helm.state.isScheduledRun
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.backhandler.BackHandler
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import io.ktor.client.HttpClient
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.launch
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import online.luchik.helm.state.DeepLink
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.ItemState

@Composable
fun TillerApp(
    http: HttpClient,
    onAuthenticated: () -> Unit = {},
    /** The desktop window titles itself after the open thread; null once forgotten. */
    onSession: (HelmSession?) -> Unit = {},
    /** This host's on-screen state for its session (HelmSession's `visibility`). */
    visibility: kotlinx.coroutines.flow.Flow<Boolean> = online.luchik.helm.VoicePresentation.foreground,
) {
    val scope = rememberCoroutineScope()

    // Reduce-motion: the OS preference or the settings toggle. The settings row
    // flips it live; MainActivity.onResume re-asks the OS, because "Remove
    // animations" can be turned on while we are backgrounded.
    LaunchedEffect(Unit) { Motion.refreshReduced() }

    TillerTheme {
        var session by remember { mutableStateOf<HelmSession?>(null) }
        LaunchedEffect(session) { onSession(session) }
        // Owned by the app, not by Helm(): an expired session unmounts Helm and
        // must not take the half-written message with it.
        val savedDraft = remember { DraftRecovery.restore() }
        val draft = rememberTextFieldState(savedDraft)
        var restoring by remember { mutableStateOf(true) }
        var connectionError by remember { mutableStateOf<String?>(null) }
        LaunchedEffect(Unit) {
            try {
                val base = Storage.get("url")
                val saved = Storage.get("token")
                if (base != null && saved != null) {
                    val credential = if (saved.startsWith("ts1.")) saved else {
                        HelmClient(http, base, saved).exchangeEnrollment().also { Storage.put("token", it) }
                    }
                    session = HelmSession(HelmClient(http, base, credential), scope, visibility)
                    onAuthenticated()
                }
            } catch (err: Exception) {
                if (err is kotlinx.coroutines.CancellationException) throw err
                connectionError = err.message ?: "Could not restore the connection."
                // Leave persisted pairing intact: a transient offline migration
                // must not destroy the only credential the user has.
            } finally {
                restoring = false
            }
        }

        // Unlocking the gate sends one refraction wave out from the Connect
        // button — the drop that opens the pond. The only full-surface shader
        // in the app, and it earns that by firing once per session with nothing
        // scrolling underneath; RippleSpec.Surface carries the reasoning and a
        // swell wide enough that a 2340px layer reads as one swell rather than
        // the banding a control-sized spec would draw here.
        //
        // Driven by an explicit unlock nonce, not by `session == null`: that
        // predicate is also crossed by "Forget this helm" below, which replayed
        // the whole 900ms full-surface swell over a live transcript on the way
        // out — the exact case the paragraph above says it never does.
        var unlockNonce by remember { mutableStateOf(0) }
        RippleReveal(
            trigger = unlockNonce,
            modifier = Modifier.fillMaxSize(),
            origin = androidx.compose.ui.geometry.Offset(0.5f, 0.62f),
            spec = RippleSpec.Surface,
        ) {
            Box(Modifier.fillMaxSize().background(Palette.Canvas)) {
                online.luchik.helm.ui.fx.Backdrop()
                val current = session
                if (restoring) {
                    Column(
                        Modifier.fillMaxSize(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        androidx.compose.material3.Text("Tiller", style = androidx.compose.material3.MaterialTheme.typography.headlineSmall, color = Palette.Text)
                        androidx.compose.material3.Text("Restoring connection…", style = androidx.compose.material3.MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                    }
                } else if (current == null) {
                    GateScreen(http, initialError = connectionError) { connected ->
                        connectionError = null
                        session = HelmSession(connected, scope, visibility).also { it.start() }
                        onAuthenticated()
                        unlockNonce++
                    }
                } else {
                    // A replaced or dropped session takes its pump, terminal
                    // poller and in-flight fetches down with it.
                    DisposableEffect(current) { onDispose { current.close() } }
                    LaunchedEffect(current.conn) {
                        if (current.conn == online.luchik.helm.state.ConnState.AuthRequired) {
                            // The re-pair state: the helm refused this device's session (expired,
                            // revoked, or signed out by the operator). Only a new token helps.
                            connectionError = "This device's session expired or was revoked. Pair again with a new token from your helm."
                            session = null
                        }
                    }
                    LaunchedEffect(current) { current.start() }
                    LaunchedEffect(current) { online.luchik.helm.PersonalContext.run(current.client) }
                    LaunchedEffect(current.forgetRequested) {
                        if (current.forgetRequested) {
                            Storage.put("token", "")
                            online.luchik.helm.state.Pairing.forget()
                            Storage.put(online.luchik.helm.state.SESSION_RENEWED_AT_KEY, "")
                            Storage.put("threadId", "")
                            Storage.put("draft.v1", "")
                            Storage.put("sendRetry.v1", "")
                            draft.clearText()
                            session = null
                        }
                    }
                    Helm(current, draft)
                }
            }
        }
    }
}

/** Width classes for one Helm: phone drawer, rail + transcript, rail + transcript + pane. */
enum class SizeClass { Compact, Medium, Expanded }

/** What the content area shows; Calls and Settings replace the chat, they do not float over it. */
private enum class Destination { Chat, Calls, Settings }

internal fun sizeClassFor(width: Dp): SizeClass = when {
    width < 560.dp -> SizeClass.Compact
    width < 1100.dp -> SizeClass.Medium
    else -> SizeClass.Expanded
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun Helm(session: HelmSession, draft: TextFieldState) {
    val scope = rememberCoroutineScope()
    val drawer = rememberDrawerState(DrawerValue.Closed)
    var drawerPresented by remember { mutableStateOf(false) }

    var sheet by remember { mutableStateOf<SheetKind?>(null) }
    var assistantVisible by remember { mutableStateOf(false) }
    var gateVisible by remember { mutableStateOf(false) }
    var laptopScreenOpen by remember { mutableStateOf(false) }
    var deviceFocus by remember { mutableStateOf<String?>(null) }
    fun assistantAction(action: String) {
        assistantVisible = false
        gateVisible = false
        deviceFocus = null
        sheet = null
        when (action) {
            "assistant" -> assistantVisible = true
            "home" -> sheet = SheetKind.Home
            "gate" -> gateVisible = true
            "music" -> { VoiceCall.end(); sheet = SheetKind.Music }
            "curtains", "ac" -> deviceFocus = action
            "voice" -> if (online.luchik.helm.VoicePresentation.state.value.active) VoiceCall.expanded.value = true else sheet = SheetKind.Voice
        }
    }
    LaunchedEffect(session) {
        DeepLink.pendingAssistant.collect { action ->
            if (action != null) {
                DeepLink.pendingAssistant.value = null
                assistantAction(action)
            }
        }
    }
    // A person opening music means "listen now"; the assistant can also ask for the
    // screen alone (action=open), so the two are tracked separately.
    var musicAutoStart by remember { mutableStateOf(true) }
    LaunchedEffect(session) {
        DeepLink.pendingUi.collect { request ->
            if (request != null) {
                DeepLink.pendingUi.value = null
                val target = sheetKindFor(request.surface)
                if (target == null) {
                    // Fail closed and say so: a silent no-op is indistinguishable
                    // from success, and this is the only place that knows.
                    session.chat.pushSys(
                        "ui-open-${request.id}", "note",
                        "I can't open \"${request.surface}\" — this app has no such screen.",
                    )
                } else {
                    musicAutoStart = request.action == "listen"
                    sheet = target
                }
            }
        }
    }
    var menuItem by remember { mutableStateOf<ItemState?>(null) }
    // Car-mode menu requests (see CarPickerHost): popups cannot open on the car
    // display, so the four remaining DropdownMenu sites hand their options here
    // and the block at the bottom of Helm renders them as a TillerSheet page.
    val carPicker = remember { CarPickerHost() }
    /** The car's own rail state: folded at first, so the car home gets the whole width. */
    var carRailOpen by remember { mutableStateOf(false) }
    // Inline media zoom: rows hand their media path here; the block at the
    // bottom of Helm draws the full-screen pinch-zoom viewer.
    val mediaZoom = remember { MediaZoomHost() }
    // A draft belongs to its conversation: another conversation shows its own
    // (empty for a new chat), and coming back restores what was typed — a model
    // pick used to wipe it. Keyed on the session so a re-authenticated Helm
    // adopts the current epoch without clearing the draft it was mounted to preserve.
    val seenConversation = remember(session) { mutableStateOf(session.conversation) }
    val drafts = remember(session) { ThreadDrafts() }
    /** The thread the composer's text was typed for. */
    val draftThread = remember(session) { mutableStateOf(session.chat.threadId) }
    LaunchedEffect(session.conversation) {
        val epoch = session.conversation
        if (epoch != seenConversation.value) {
            seenConversation.value = epoch
            draft.setTextAndPlaceCursorAtEnd(drafts.switch(draftThread.value, session.chat.threadId, draft.text.toString()))
            draftThread.value = session.chat.threadId
        }
        // Let typing settle before persisting: on Android the draft now goes
        // through the Keystore, which is not a per-keystroke path.
        snapshotFlow { Triple(draft.text.toString(), session.chat.threadId, session.restoringThread) }.collectLatest { (text, thread, restoring) ->
            // The same conversation under a new id is a lazily started thread: the draft goes with it.
            if (session.conversation == epoch) draftThread.value = thread
            if (!restoring) {
                delay(350)
                DraftRecovery.save(text, thread)
            }
        }
    }

    fun closeDrawer() {
        drawerPresented = false
        scope.launch { drawer.close() }
    }

    // A notification tap (the daily digest names its thread) lands here once a
    // session exists: clear whatever surface is up and open that thread.
    LaunchedEffect(session) {
        DeepLink.pendingThread.collect { id ->
            if (id == null) return@collect
            DeepLink.pendingThread.value = null
            assistantVisible = false; gateVisible = false; deviceFocus = null
            menuItem = null
            carPicker.close()
            mediaZoom.close()
            sheet = null
            closeDrawer()
            if (session.chat.threadId != id) session.openThread(id)
        }
    }

    // True while the expanded desktop layout hosts pane-able sheets itself;
    // read outside BoxWithConstraints by the modal `when (sheet)` below.
    var paneHosting by remember { mutableStateOf(false) }

    // ------------------------------------------------------------ desktop
    // Keyboard chords from the window. The newest mounted Helm owns them.
    DisposableEffect(session) {
        val handler: (ShortcutAction) -> Boolean = { action ->
            when (action) {
                ShortcutAction.NewThread -> { sheet = null; session.newThread(); true }
                ShortcutAction.ToggleRail -> { AppPreferences.updateRailVisible(!AppPreferences.railVisible); true }
                ShortcutAction.TogglePane -> { AppPreferences.updatePaneVisible(!AppPreferences.paneVisible); true }
                ShortcutAction.Palette, ShortcutAction.Search -> { AppPreferences.updateRailVisible(true); true }
                ShortcutAction.Escape, ShortcutAction.Stop -> when {
                    carPicker.pending != null -> { carPicker.close(); true }
                    menuItem != null -> { menuItem = null; true }
                    sheet != null -> { sheet = null; true }
                    session.chat.running -> { session.interrupt(); true }
                    else -> false
                }
                ShortcutAction.FocusTerminal -> {
                    val address = session.sessions.firstOrNull { it.id == session.chat.threadId }?.window
                    address != null && DesktopBridge.focusWindow(address)
                }
                ShortcutAction.ToggleFollow -> { AppPreferences.updateFollowFocus(!AppPreferences.followFocus); true }
                ShortcutAction.AllowOnce -> {
                    val approval = session.approvals.firstOrNull { it.belongsTo(session.chat.threadId) }
                    if (approval != null) { session.decide(approval, Verdict.Once); true } else false
                }
                ShortcutAction.Deny -> {
                    val approval = session.approvals.firstOrNull { it.belongsTo(session.chat.threadId) }
                    if (approval != null) { session.decide(approval, Verdict.Deny); true } else false
                }
                is ShortcutAction.RailIndex -> {
                    // Scheduled runs sit folded at the drawer's end: the chord counts the rows it shows.
                    val rows = session.sessions.filter { it.live || it.detached }.map { it.id } +
                        session.threads.filterNot { it.isScheduledRun() }.map { it.id }
                    val id = rows.getOrNull(action.index)
                    if (id != null) { sheet = null; scope.launch { session.openThread(id) }; true } else false
                }
                else -> false
            }
        }
        Shortcuts.handler = handler
        onDispose { if (Shortcuts.handler === handler) Shortcuts.handler = null }
    }

    if (DesktopBridge.available) {
        // Approvals as shell toasts with Allow once / Session / Deny, only
        // while another window has focus; decided ones take their card down.
        val notified = remember(session) { mutableSetOf<Long>() }
        LaunchedEffect(session) {
            snapshotFlow { session.approvals.map { it.id } }.collect { ids ->
                notified.filter { it !in ids }.forEach { gone ->
                    DesktopBridge.dismissNotification("approval-$gone")
                    notified.remove(gone)
                }
                session.approvals.toList().forEach { approval ->
                    if (!notified.add(approval.id)) return@forEach
                    if (DesktopBridge.selfFocused()) return@forEach
                    val (verb, evidence) = describeApproval(approval)
                    val title = session.chat.threadName?.takeIf { it.isNotBlank() } ?: "Tiller"
                    DesktopBridge.notify(
                        key = "approval-${approval.id}",
                        summary = "Approval · $title",
                        body = listOfNotNull(tr(verb), evidence?.let { oneLine(it, 160) }).joinToString("\n"),
                        actions = listOf("once" to "Allow once", "session" to "Session", "deny" to "Deny"),
                    ) { key ->
                        val verdict = when (key) { "once" -> Verdict.Once; "session" -> Verdict.Session; "deny" -> Verdict.Deny; else -> null }
                        if (verdict != null) scope.launch {
                            if (session.approvals.any { it.id == approval.id }) session.decide(approval, verdict)
                        }
                    }
                }
            }
        }
        val asked = remember(session) { mutableSetOf<Long>() }
        LaunchedEffect(session) {
            snapshotFlow { session.clarifies.map { it.id } }.collect {
                session.clarifies.toList().forEach { clarify ->
                    if (!asked.add(clarify.id) || DesktopBridge.selfFocused()) return@forEach
                    DesktopBridge.notify(
                        key = "clarify-${clarify.id}",
                        summary = "Question · " + (session.chat.threadName?.takeIf { it.isNotBlank() } ?: "Tiller"),
                        body = oneLine(clarify.question, 200),
                        actions = listOf("open" to "Open Tiller"),
                    ) { key ->
                        if (key == "open") DeepLink.pendingThread.value = clarify.threadId ?: session.chat.threadId
                    }
                }
            }
        }
        LaunchedEffect(session) {
            snapshotFlow { session.chat.notice }.collect { notice ->
                if (notice == null || DesktopBridge.selfFocused()) return@collect
                // A watched terminal's poller reports a missed read as a notice
                // and retries by itself; that is not an agent failure.
                if (notice.message.contains("retrying", ignoreCase = true)) return@collect
                val title = session.chat.threadName?.takeIf { it.isNotBlank() } ?: "Tiller"
                DesktopBridge.notify(
                    key = "notice-${session.chat.threadId}",
                    summary = "$title · " + when (notice.kind) {
                        NoticeKind.Error -> "agent failed"
                        NoticeKind.Auth -> "authentication needed"
                        NoticeKind.RateLimit -> "rate limited"
                        NoticeKind.Overloaded -> "provider overloaded"
                        NoticeKind.Context -> "context full"
                        NoticeKind.NotSteerable -> "cannot steer"
                        NoticeKind.Connection -> "connection interrupted"
                        NoticeKind.Loading -> "thread unavailable"
                        NoticeKind.Attachment -> "attachment needs attention"
                        NoticeKind.Action -> "action failed"
                    },
                    body = oneLine(notice.message, 200),
                    // Only a lost credential is critical (red in the shell); a
                    // failed turn is information the transcript already carries.
                    critical = notice.kind == NoticeKind.Auth,
                )
            }
        }
        // Follow focus: the transcript switches to the thread of whichever
        // headed terminal Hyprland focuses. A non-empty draft pauses it.
        LaunchedEffect(session, AppPreferences.followFocus) {
            if (!AppPreferences.followFocus) return@LaunchedEffect
            DesktopBridge.activeWindowFlow().distinctUntilChangedBy { it.address }.collectLatest { window ->
                delay(300)
                if (draft.text.isNotBlank()) return@collectLatest
                val match = session.sessions.firstOrNull {
                    it.window == window.address || (window.title.isNotBlank() && it.windowTitle == window.title)
                } ?: return@collectLatest
                if (match.id != session.chat.threadId) {
                    sheet = null
                    session.openThread(match.id)
                }
            }
        }
    }

    CompositionLocalProvider(LocalCarPicker provides carPicker, LocalMediaZoom provides mediaZoom) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
    val sizeClass = sizeClassFor(maxWidth)
    val compact = sizeClass == SizeClass.Compact
    // The car display is wide but short (800x480 dp on a common head unit): the threads rail would
    // take a third of it and the context pane would squeeze the content further. The car starts with
    // the rail folded (the menu still unfolds it, without touching the desktop preference) and never
    // shows the pane; car sheets are full pages anyway (SheetHost.Car).
    val inCar = LocalSheetHost.current == SheetHost.Car
    val paneShown = sizeClass == SizeClass.Expanded && AppPreferences.paneVisible && !inCar
    val railShown = !compact && if (inCar) carRailOpen else AppPreferences.railVisible
    SideEffect { paneHosting = paneShown }

    val onOpen: (String) -> Unit = { id ->
        sheet = null
        scope.launch { session.openThread(id) }
        if (compact) closeDrawer()
    }
    val onHome: () -> Unit = { if (compact) closeDrawer(); sheet = SheetKind.Home }
    val onCalls: () -> Unit = { if (compact) closeDrawer(); sheet = SheetKind.Calls }
    val onSettings: () -> Unit = { if (compact) closeDrawer(); sheet = SheetKind.Settings }
    val onLaptopScreen: () -> Unit = { if (compact) closeDrawer(); laptopScreenOpen = true }

    val content: @Composable (onMenu: () -> Unit) -> Unit = { onMenu ->
        // Depth, not just dimming. When a sheet rises the surface behind it
        // recedes — scales back, lifts slightly, and grows corners — so the
        // sheet reads as a card resting on something physical instead of a
        // panel over a flat wall. This is the cheap half of the "real" feel:
        // pure graphicsLayer, no shader, no extra render pass. A sheet hosted
        // in the desktop pane is beside the transcript, so nothing recedes.
        val modalSheet = sheet != null && sheet != SheetKind.Calls && sheet != SheetKind.Settings && !(paneShown && sheet?.inPane == true)
        val receding = modalSheet || menuItem != null || session.callConsentLabel != null
        // Held as State, not read via `by`, so the spring is a draw-phase read
        // (DESIGN-NOTES R4). Reading it in composition recomposed ChatScreen —
        // the whole transcript — on every frame of the recede.
        // specOrSnap, not a bare spring: the frosted backdrop stays under
        // reduce-motion (see below — it is material, not movement), but the
        // *ramp* is movement. Without this a full-screen BlurEffect still
        // animated its radius 0 -> 18dp over ~400ms on every sheet open with
        // animations turned off, which is the one thing the setting is for.
        val depth = animateFloatAsState(
            targetValue = if (receding) 1f else 0f,
            animationSpec = Motion.specOrSnap(spring(Motion.SLIDE_RATIO, Motion.SLIDE_STIFF)),
            label = "sheet-depth",
        )
        Box(
            Modifier.graphicsLayer {
                // Scale is motion and answers to reduce-motion; the frosted
                // backdrop is material, not movement, so it stays either way —
                // it is what separates the layers for anyone who has animations
                // turned off.
                val recede = if (Motion.reduced) 0f else depth.value
                val s = 1f - 0.018f * recede
                scaleX = s
                scaleY = s
                translationY = -10.dp.toPx() * recede
                shape = RoundedCornerShape(26.dp * recede)
                clip = recede > 0.01f
                // Frosted backdrop instead of a flat black wash. GPU-native
                // (RenderEffect on API 31+, no-op below), bounded to the life
                // of the sheet — never a persistent blur behind scrolling
                // content, which is the case the research warns about.
                renderEffect = if (depth.value > 0.01f) {
                    val r = 4.dp.toPx() * depth.value
                    BlurEffect(r, r, TileMode.Decal)
                } else null
            }.drawWithContent {
                drawContent()
                // Without this the depth effect is invisible. The transcript is
                // near-black, so blurring it yields a void: a dark card on a
                // dark ground with no boundary. Glass reads as glass because it
                // has its own faint luminance and a lit edge — so lift the
                // surface a hair and draw the rim. Both scale with the recede,
                // so at rest (depth 0) nothing is drawn at all.
                val recede = if (Motion.reduced) 0f else depth.value
                if (recede <= 0.01f) return@drawWithContent
                val w = 1.dp.toPx()
                val radius = 26.dp.toPx() * recede
                drawRoundRect(
                    color = Color.White.copy(alpha = 0.035f * recede),
                    cornerRadius = CornerRadius(radius, radius),
                )
                drawRoundRect(
                    color = Color.White.copy(alpha = 0.14f * recede),
                    topLeft = Offset(w / 2f, w / 2f),
                    size = Size(size.width - w, size.height - w),
                    cornerRadius = CornerRadius(
                        (radius - w / 2f).coerceAtLeast(0f),
                        (radius - w / 2f).coerceAtLeast(0f),
                    ),
                    style = Stroke(width = w),
                )
            },
        ) {
            // Calls and Settings are destinations in the same room, not modal sheets: they replace the
            // chat over the same root glow, so the glow behind the composer simply keeps going under them
            // (owner 2026-09-20: "i dont want settings as bottom sheet … settings should inherit composer
            // animation not redraw new one"). A short crossfade — the page is a swap, not a slide.
            val destination = when {
                sheet == SheetKind.Calls -> Destination.Calls
                sheet == SheetKind.Settings && !(paneShown && SheetKind.Settings.inPane) -> Destination.Settings
                else -> Destination.Chat
            }
            // The chat stays composed under a page: nothing re-fetches, re-grows or re-enters when the page
            // closes (owner 2026-09-20: "jank on transition suggestion before load and after load empty chat").
            // Under a page it only stops drawing, answering touches and speaking to accessibility.
            val pageUp = destination != Destination.Chat
            var lastPage by remember { mutableStateOf(Destination.Settings) }
            if (pageUp) lastPage = destination
            val chatAlpha = animateFloatAsState(
                targetValue = if (pageUp) 0f else 1f,
                animationSpec = Motion.specOrSnap(androidx.compose.animation.core.tween(180)),
                label = "chat-under-page",
            )
            Box(Modifier.fillMaxSize()) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .graphicsLayer { alpha = chatAlpha.value }
                        .then(if (pageUp) Modifier.clearAndSetSemantics { }.pointerInput(Unit) {
                            awaitPointerEventScope { while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() } }
                        } else Modifier),
                ) {
                    ChatScreen(
                        session = session,
                        draft = draft,
                        onMenu = onMenu,
                        onOpenSheet = { sheet = it },
                        onItemMenu = { menuItem = it },
                        decisionsInPane = paneShown,
                    )
                }
                androidx.compose.animation.AnimatedVisibility(
                    visible = pageUp,
                    enter = Motion.enterOrNone(androidx.compose.animation.fadeIn(Motion.enterTween(180))),
                    exit = Motion.exitOrNone(androidx.compose.animation.fadeOut(Motion.exitTween(140))),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    when (lastPage) {
                        Destination.Calls -> CallsScreen(session, onOpened = { sheet = null }, onMenu = onMenu)
                        Destination.Settings -> SettingsSheet(
                            session,
                            onDismiss = { sheet = null },
                            openSheet = { sheet = it },
                            onReflected = { sheet = null },
                        )
                        Destination.Chat -> {}
                    }
                }
            }
        }
    }

    if (compact) {
    val drawerWidth = (maxWidth * 0.75f).coerceAtMost(320.dp)
    val drawerCorner by animateDpAsState(
        if (drawer.targetValue == DrawerValue.Open) 12.dp else 20.dp,
        animationSpec = Motion.specOrSnap(spring(dampingRatio = 1f, stiffness = 467f)),
        label = "drawer-meniscus",
    )
    // The drawer's black glass blurs the content behind it: the content is the haze source, the drawer the effect.
    val hazeState = remember { dev.chrisbanes.haze.HazeState() }
    // Opening the drawer takes the keyboard down and drops the composer's focus (owner: "on drawer open
    // auto hide keyboard"), and re-lights the room's glow; closing re-lights it too.
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    val focusManager = androidx.compose.ui.platform.LocalFocusManager.current
    // Armed after the first run: the effect also fires for the initial Closed, which is not a drawer event.
    var drawerPulseArmed by remember { mutableStateOf(false) }
    LaunchedEffect(drawer.targetValue) {
        if (drawer.targetValue == DrawerValue.Open) { keyboard?.hide(); focusManager.clearFocus(force = true) }
        if (drawerPulseArmed) online.luchik.helm.ui.fx.Glow.pulse(0.7f) else drawerPulseArmed = true
    }
    // The blur source costs a full-window offscreen layer on every frame it is attached; the drawer is
    // the only reader, so the content is a source only while the drawer is on screen (open, moving, or
    // any part of it showing). Closed drawer → no layer (2026-09-20 review: focused-composer blink frames).
    val drawerWidthPx = with(androidx.compose.ui.platform.LocalDensity.current) { drawerWidth.toPx() }
    val drawerShowing by remember(drawerWidthPx) {
        androidx.compose.runtime.derivedStateOf {
            drawer.targetValue == DrawerValue.Open || drawer.isAnimationRunning ||
                (!drawer.currentOffset.isNaN() && drawer.currentOffset > -drawerWidthPx + 1f)
        }
    }
    // Draw-phase read (see LocalDrawerProgress): the composer fades with the drawer's travel.
    val drawerProgress: () -> Float = {
        val offset = drawer.currentOffset
        if (offset.isNaN() || drawerWidthPx <= 0f) 0f else (1f + offset / drawerWidthPx).coerceIn(0f, 1f)
    }
    // The root glow (behind the composer) reads the same lambda: it fades out as the drawer's aurora
    // fades in, both following the finger (owner 2026-09-20: "aurora on composer bottom fade out …
    // depending on swipe position of drawer and aurora top fade in, and vice versa").
    androidx.compose.runtime.SideEffect { DrawerSwipe.progress = drawerProgress }
    ModalNavigationDrawer(
        drawerState = drawer,
        scrimColor = Color.Black.copy(alpha = 0.5f),
        drawerContent = {
            androidx.compose.runtime.CompositionLocalProvider(LocalHazeState provides hazeState) {
            ModalDrawerSheet(
                modifier = Modifier.width(drawerWidth),
                drawerState = drawer,
                // The sheet itself is clear: the drawer's black glass (ThreadsDrawer) is the pane.
                drawerContainerColor = Color.Transparent,
                drawerContentColor = Palette.Text,
                drawerShape = androidx.compose.foundation.shape.RoundedCornerShape(
                    topEnd = drawerCorner, bottomEnd = drawerCorner,
                ),
            ) {
                ThreadsDrawer(
                    session = session,
                    open = drawer.targetValue == DrawerValue.Open,
                    animate = true,
                    progress = drawerProgress,
                    onOpen = onOpen,
                    onHome = onHome,
                    onCalls = onCalls,
                    onSettings = onSettings,
                    onLaptopScreen = onLaptopScreen,
                )
            }
            }
        },
    ) {
        Box(Modifier.fillMaxSize().then(if (drawerShowing) Modifier.hazeSource(hazeState) else Modifier)) {
        androidx.compose.runtime.CompositionLocalProvider(LocalDrawerProgress provides drawerProgress) {
        content {
            // Mark ownership before the opening animation begins.
            // During that interval currentValue is still Closed; a
            // fast Back must close this surface, not finish the app.
            drawerPresented = true
            keyboard?.hide()
            focusManager.clearFocus(force = true)
            // Open on the tap, not after the network. Awaiting the
            // refresh here made the menu button dead for as long as the
            // helm took to answer — measured at ~6s on device, which
            // reads as a broken button, and offline it never opened.
            scope.launch { drawer.open() }
            // Session ownership changes outside the app (new Ghostty
            // panes, exits, wrapper switches), so the list still has to
            // refresh — concurrently, landing in place. ThreadsDrawer's
            // own LaunchedEffect covers the first open; this keeps
            // reopens current without blocking the animation.
            scope.launch { session.refreshThreads() }
        }
        }
        }
    }
    } else {
        // Desktop widths: the drawer becomes a permanent rail and, when the
        // window is wide enough, a context pane joins on the right. The menu
        // glyph now folds the rail away instead of sliding a drawer in.
        androidx.compose.runtime.SideEffect { DrawerSwipe.progress = { 0f } }
        Row(Modifier.fillMaxSize()) {
            // The rail folds (180 ms width) instead of cutting: a layout change the eye should be able to
            // follow, same spec as the phone's sheets; reduced motion collapses it to an instant swap.
            androidx.compose.animation.AnimatedVisibility(
                visible = railShown,
                enter = Motion.enterOrNone(androidx.compose.animation.expandHorizontally(Motion.enterTween(180))),
                exit = Motion.exitOrNone(androidx.compose.animation.shrinkHorizontally(Motion.enterTween(160))),
            ) {
                Box(Modifier.width(264.dp).fillMaxHeight()) {
                    ThreadsDrawer(
                        session = session,
                        open = true,
                        // The rail is always on screen: a still aurora, no drift (desktop fx stay inert).
                        animate = false,
                        onOpen = onOpen,
                        onHome = onHome,
                        onCalls = onCalls,
                        onSettings = onSettings,
                        onLaptopScreen = onLaptopScreen,
                    )
                }
            }
            Box(Modifier.weight(1f).fillMaxHeight()) {
                content { if (inCar) carRailOpen = !carRailOpen else AppPreferences.updateRailVisible(!AppPreferences.railVisible) }
            }
            if (paneShown) {
                ContextPane(session, sheet, onSheet = { sheet = it }, modifier = Modifier.width(380.dp))
            }
        }
    }

    } // Measure against the window, not the drawer's own constraints.

    val drawerActive = drawerPresented ||
        drawer.currentValue != DrawerValue.Closed || drawer.targetValue != DrawerValue.Closed
    BackHandler(enabled = drawerActive || sheet != null || menuItem != null || carPicker.pending != null || mediaZoom.pending != null) {
        // Topmost surface first: the drawer can sit over Calls (a sheet), and
        // Back there must close the drawer, not the destination under it.
        when {
            mediaZoom.pending != null -> mediaZoom.close()
            carPicker.pending != null -> carPicker.close()
            menuItem != null -> menuItem = null
            drawerActive -> closeDrawer()
            sheet != null -> sheet = null
        }
    }

    // Modal presentation; the expanded desktop layout hosts the pane-able
    // kinds itself (ContextPane), so they are skipped here while it does.
    val hostedInPane = paneHosting && sheet?.inPane == true
    when (sheet) {
        // In the car "Talk to Tiller" means talk now: start listening at once, voice-first, instead
        // of a Start button below the fold of a 480 dp head unit. Closing the page stops the mic.
        SheetKind.Voice -> VoiceSheet(session, autoStart = LocalSheetHost.current == SheetHost.Car) { sheet = null }
        SheetKind.Music -> VoiceSheet(session, music = true, autoStart = musicAutoStart) {
            sheet = null
            musicAutoStart = true
        }
        SheetKind.Models -> if (!hostedInPane) ModelSheet(session) { sheet = null }
        SheetKind.Mode -> if (!hostedInPane) ModeSheet(session) { sheet = null }
        SheetKind.Workdir -> if (!hostedInPane) WorkdirSheet(session) { sheet = null }
        SheetKind.Settings -> {} // A page in the content area (see `content`); the expanded pane hosts it itself.
        SheetKind.Home -> if (!hostedInPane) HomeSheet(session) { sheet = null }
        SheetKind.Calls -> {} // Full destination within the same drawer, not a modal sheet.
        null -> {}
    }

    if (assistantVisible) AssistantLauncher(::assistantAction) { assistantVisible = false }
    if (gateVisible) AssistantGateControls(session) { gateVisible = false }
    if (laptopScreenOpen) LaptopScreenViewer({ session.client.screenLink() }) { laptopScreenOpen = false }
    deviceFocus?.let { surface -> FocusedDeviceControls(session, surface) { deviceFocus = null } }

    menuItem?.let { item ->
        MessageMenuSheet(
            session = session,
            item = item,
            onDismiss = { menuItem = null },
            onEditResend = { text ->
                draft.setTextAndPlaceCursorAtEnd(text)
            },
        )
    }
    // A car-mode menu request renders like any sheet: a full TillerSheet page
    // (the car branch paints it opaque over the whole display), with the
    // current choice highlighted through SheetRow's `current`.
    carPicker.pending?.let { spec ->
        TillerSheet(spec.title, { carPicker.close() }) {
            Column(
                Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Car-sized rows: this picker only ever opens on the car display.
                spec.options.forEach { opt ->
                    CarPickerRow(opt, current = opt.id == spec.selected) {
                        carPicker.close()
                        spec.onPick(opt.id)
                    }
                }
            }
        }
    }
    // Inline media zoom: the viewer sits over everything — its own Dialog
    // window on phone/desktop, an in-window layer on the car host, which
    // cannot open dialog windows (MediaZoomFrame).
    mediaZoom.pending?.let { request ->
        MediaZoomViewer(session.client, request.path, request.preview) { mediaZoom.close() }
    }
    CallConsentSheet(session)
    }
}
