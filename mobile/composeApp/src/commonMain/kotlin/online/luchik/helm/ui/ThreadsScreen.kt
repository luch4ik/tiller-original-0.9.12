package online.luchik.helm.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import online.luchik.helm.ui.HostedTextField as BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import online.luchik.helm.ui.fx.aurora
import online.luchik.helm.ui.fx.auroraWash
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import online.luchik.helm.DesktopBridge
import online.luchik.helm.Haptics
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.state.ClaudeSession
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.ThreadSummary
import online.luchik.helm.state.ago
import online.luchik.helm.state.isScheduledRun
import online.luchik.helm.state.nowMs
import online.luchik.helm.state.running
import online.luchik.helm.state.subduedSession

/**
 * "Monoglow layout + aurora design" (owner pick, 2026-09-20 19:2x): the aurora
 * drifts behind the wordmark, four glyph nav rows, lowercase mono group words,
 * then what is running on the laptop — one line per agent, mono name + age —
 * and the conversation history bucketed by recency, one line each. The pane is
 * the black glass from [smokedGlass]; nothing in here paints a card or an outline.
 */
@Composable
fun ThreadsDrawer(
    session: HelmSession,
    onOpen: (String) -> Unit,
    onHome: () -> Unit = {},
    onCalls: () -> Unit = {},
    onSettings: () -> Unit = {},
    /** The laptop's own screen, shown inside the app (LaptopScreenViewer). */
    onLaptopScreen: () -> Unit = {},
    /** Whether the drawer is presented. ModalNavigationDrawer keeps this
     * content composed while closed, so presence polling keys on it. */
    open: Boolean = true,
    /** Phone drawer: the aurora drifts and the selected wash breathes; the desktop rail keeps both still. */
    animate: Boolean = true,
    /** Swipe position 0 → 1 (draw-phase lambda): the header aurora fades in with it. Rail: always 1. */
    progress: () -> Float = { 1f },
) {
    val filter = rememberTextFieldState()
    val scope = rememberCoroutineScope()
    var searching by remember { mutableStateOf(false) }
    val needle = filter.text.toString().trim().lowercase()
    var acting by remember { mutableStateOf<String?>(null) }
    var liveExpanded by remember { mutableStateOf(false) }
    // The Live drawer's spawn flow: "+" → engine sheet → helm spawns a fresh
    // interactive agent in tmux; the list refreshes and the row appears.
    var spawnOpen by remember { mutableStateOf(false) }
    var spawnError by remember { mutableStateOf<String?>(null) }
    var spawning by remember { mutableStateOf(false) }

    fun spawn(engine: String) {
        if (spawning) return
        spawning = true
        spawnError = null
        scope.launch {
            try {
                session.spawnAgent(engine)
                spawnOpen = false
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                spawnError = error.message ?: "Could not spawn the agent."
            } finally {
                spawning = false
            }
        }
    }

    LaunchedEffect(Unit) { session.refreshThreads() }
    // Headed/detached counts are a live process snapshot on the helm's
    // machine — tmux clients attach and drop within seconds. Refresh when the
    // drawer is presented and keep ticking while it stays open; keyed on
    // `open` so a closed drawer never polls. refreshThreads() already no-ops
    // while a fetch is in flight, so this is safe to call on a tick.
    LaunchedEffect(open) {
        if (!open) return@LaunchedEffect
        session.refreshThreads()
        while (true) {
            // While the helm pushes presence (`tiller/sessions`, HelmSession.sessionsLive) the
            // 6 s poll is redundant; keep a 30 s fallback so a stalled push still recovers.
            delay(if (session.sessionsLive) 30_000 else 6_000)
            session.refreshPresence()
        }
    }

    val threads = session.threads.filter {
        (AppPreferences.showLaptopSessions || !it.id.startsWith("terminal-")) &&
            (needle.isEmpty() || it.title.lowercase().contains(needle))
    }
    // The Hermes scheduler's runs fold into one group: two jobs held a third of the
    // drawer and pushed real chats out of reach within a week.
    val chats = threads.filter { !it.isScheduledRun() }
    val scheduled = threads.filter { it.isScheduledRun() }
    var scheduledExpanded by remember { mutableStateOf(false) }

    val known = remember(session.threads) { session.threads.map { it.id }.toSet() }
    val machineSessions = if (AppPreferences.showLaptopSessions) session.sessions.filter { it.id !in known } else emptyList()
    // Apply the same query to presence and persisted history.
    // `detached` counts: it is running and attachable, it just has no visible
    // terminal. Leaving it out of here is what made an already-running session
    // look identical to a dead transcript.
    val liveNow = if (AppPreferences.showLaptopSessions) session.sessions.filter {
        it.running && (needle.isEmpty() || it.matches(needle))
    } else emptyList()
    val matchingIdle = machineSessions
        .filter { !it.running }
        .filter { needle.isEmpty() || it.matches(needle) }
    // The machine-wide Claude store is useful history, but showing 25 unrelated
    // sessions in every new-thread drawer makes them look attached to the open
    // conversation. Keep live terminals visible; reveal idle machine history
    // only when the operator deliberately searches for it.
    val idleMachine = if (needle.isEmpty()) emptyList() else matchingIdle.take(25)

    var now by remember { mutableStateOf(nowMs()) }
    LaunchedEffect(open) {
        if (!open) return@LaunchedEffect
        now = nowMs()
        while (true) { delay(30_000); now = nowMs() }
    }
    val day = 86_400L
    val buckets = listOf(
        "Today" to chats.filter { now / 1000 - it.updatedAt < day },
        "This week" to chats.filter { (now / 1000 - it.updatedAt) in day until 7 * day },
        "Older" to chats.filter { now / 1000 - it.updatedAt >= 7 * day },
    ).filter { it.second.isNotEmpty() }

    val liveRows = orderLiveRows(liveNow.map { liveRowOf(it, if (session.laptopUnavailable) session.sessionsListedAt ?: session.sessionsUpdatedAt else now) })
    val liveVisible = visibleLiveRows(liveRows, liveExpanded)

    Column(
        Modifier
            .fillMaxHeight()
            .fillMaxWidth()
            .smokedGlass(),
    ) {
        DrawerHeader(
            filter = filter,
            searching = searching,
            onSearch = { searching = true },
            onCollapse = { filter.clearText(); searching = false },
            animate = animate && open,
            progress = progress,
        )
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(2.dp),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(
                start = 8.dp, end = 8.dp, bottom = 12.dp,
            ),
        ) {
            // The nav rows scroll with the history (owner 2026-11-05): pinned, they held a third of
            // a landscape head unit's height above the list. A new conversation is the top bar's +.
            item(key = "__nav") { NavColumn(onHome = onHome, onCalls = onCalls, onSettings = onSettings) }
            if (AppPreferences.showLaptopSessions) {
                item(key = "__live-label") {
                    val listedAt = session.sessionsListedAt ?: session.sessionsUpdatedAt
                    val age = if (listedAt > 0) relativeToolAge(listedAt, now)?.removeSuffix(" ago") else null
                    val status = when {
                        session.laptopConnected == false -> " · offline" + (age?.let { " · last seen $it" } ?: "")
                        session.sessionsStale || session.sessionsError != null -> age?.let { " · list from $it ago" } ?: " · offline"
                        else -> ""
                    }
                    Column {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            SectionLabel(tr("Live on laptop") + status, Modifier.weight(1f))
                            // The drawer's "+": spawn a fresh interactive agent
                            // (Claude or Codex) on the laptop helm.
                            if (AppPreferences.showLaptopSessions && !session.laptopUnavailable) {
                                Box(
                                    Modifier.size(30.dp).semantics { contentDescription = "Spawn new agent" }
                                        .pressable(scaleTo = 0.9f) { spawnOpen = true },
                                    contentAlignment = Alignment.Center,
                                ) { StrokeIcon(Glyph.Plus, Palette.TextFaint, 15.dp) }
                            }
                        }
                        if (session.sessionsError != null && liveRows.isEmpty()) Text(session.sessionsError.orEmpty(),
                            style = MaterialTheme.typography.labelSmall, color = Palette.TextGhost,
                            modifier = Modifier.padding(horizontal = 12.dp))
                    }
                }
                if (liveRows.isNotEmpty()) {
                    // Keys carry a prefix: a live session can also be a Tiller thread
                    // (`claude-<id>` in a bucket below), and LazyColumn keys must be unique.
                    items(liveVisible.size, key = { "live-" + liveVisible[it].id }) { i ->
                        val row = liveVisible[i]
                        // Busy sessions sort first; a session that turns busy glides up instead of jumping.
                        androidx.compose.foundation.layout.Box(listPlacement(fade = false)) { LiveSessionRow(
                            row = row,
                            index = i,
                            current = row.id == session.chat.threadId,
                            pulse = open && !session.laptopUnavailable,
                            offline = session.laptopUnavailable,
                            waiting = row.id in session.waitingThreadIds(),
                            animate = animate && open,
                            onFocusTerminal = row.window?.takeIf { DesktopBridge.available }
                                ?.let { address -> { DesktopBridge.focusWindow(address) } },
                            onTap = { onOpen(row.id) },
                        ) }
                    }
                    if (liveRowsOverflow(liveRows)) {
                        item(key = "__live-toggle") {
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 40.dp)
                                    .semantics { contentDescription = "Toggle live session list" }
                                    .pressable { liveExpanded = !liveExpanded }
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    if (liveExpanded) tr("fewer sessions")
                                    else tr("all {n} sessions").replace("{n}", liveRows.size.toString()),
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
                                    color = Palette.TextGhost,
                                    modifier = Modifier.weight(1f),
                                )
                                StrokeIcon(if (liveExpanded) Glyph.Up else Glyph.ChevronRight, Palette.TextGhost, 13.dp)
                            }
                        }
                    }
                } else if (session.sessionsError == null && session.threadsLoaded && needle.isEmpty()) {
                    // The switch is on and the helm answered: nothing is running. Said quietly,
                    // so an empty section is not mistaken for a failed fetch (that is the note below).
                    item(key = "__live-empty") {
                        Text(
                            tr("No live sessions"),
                            style = MaterialTheme.typography.labelSmall,
                            color = Palette.TextGhost,
                            modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 10.dp, bottom = 4.dp),
                        )
                    }
                }
                // The fallback when live sessions misbehave: the laptop's own screen, inside the
                // app. Not on the desktop app, which runs on that laptop.
                if (!DesktopBridge.available) item(key = "__laptop-screen") { LaptopScreenRow(onLaptopScreen) }

            }

            buckets.forEach { (name, list) ->
                item(key = "__bucket-$name") { SectionLabel(tr(name)) }
                items(list.size, key = { list[it].id }) { i ->
                    val thread = list[i]
                    // A conversation that moves to the top glides there; the row keeps its own entrance.
                    androidx.compose.foundation.layout.Box(listPlacement(fade = false)) { SavedThreadRow(
                        thread = thread, index = i, session = session, now = now, animate = animate && open,
                        acting = acting == thread.id,
                        onAct = { acting = if (acting == thread.id) null else thread.id },
                        onDismissAct = { acting = null },
                        onOpen = onOpen,
                    ) }
                }
            }

            if (scheduled.isNotEmpty()) {
                item(key = "__scheduled-label") { SectionLabel(tr("Scheduled runs") + " · " + scheduled.size) }
                if (scheduledExpanded || needle.isNotEmpty()) {
                    items(scheduled.size, key = { scheduled[it].id }) { i ->
                        val thread = scheduled[i]
                        SavedThreadRow(
                            thread = thread, index = i, session = session, now = now, animate = animate && open,
                            acting = acting == thread.id,
                            onAct = { acting = if (acting == thread.id) null else thread.id },
                            onDismissAct = { acting = null },
                            onOpen = onOpen,
                        )
                    }
                }
                if (needle.isEmpty()) {
                    item(key = "__scheduled-toggle") {
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 40.dp)
                                .semantics { contentDescription = "Toggle scheduled runs" }
                                .pressable { scheduledExpanded = !scheduledExpanded }
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                tr(if (scheduledExpanded) "hide scheduled runs" else "show scheduled runs"),
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
                                color = Palette.TextGhost,
                                modifier = Modifier.weight(1f),
                            )
                            StrokeIcon(if (scheduledExpanded) Glyph.Up else Glyph.ChevronRight, Palette.TextGhost, 13.dp)
                        }
                    }
                }
            }
            if (session.hermesCursor != null) {
                item(key = "__older-threads") { OlderThreadsRow(session) }
            }

            if (threads.isEmpty() && idleMachine.isEmpty() && liveNow.isEmpty() && session.threadsLoaded && needle.isNotEmpty()) {
                item { DrawerNote("No matches") }
            }
            session.threadsError?.let { error ->
                item(key = "__history-error") {
                    Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                        Text(error, style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 44.dp)
                                .pressable { scope.launch { session.refreshThreads() } },
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(tr("Retry conversations"), style = MaterialTheme.typography.bodyMedium, color = Palette.TextDim)
                        }
                    }
                }
            }
            if (session.threadsLoaded && !session.threadsLoading && session.threadsError == null && threads.isEmpty() && needle.isEmpty()) {
                item { DrawerNote("No conversations yet") }
            }
            if (session.threadsLoading && !session.threadsLoaded) {
                item {
                    Row(
                        Modifier.padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        // RunSpinner, not a bare CircularProgressIndicator: the one busy indicator that
                        // honours reduce-motion (Motion.kt).
                        RunSpinner(size = 14.dp, color = Palette.Mauve, strokeWidth = 2.dp)
                        Spacer(Modifier.width(10.dp))
                        DrawerNote("Reading threads…")
                    }
                }
            }

            if (idleMachine.isNotEmpty()) {
                item(key = "__machine-label") { SectionLabel(tr("Agent history · this machine")) }
                items(idleMachine.size, key = { idleMachine[it].id }) { i ->
                    HistorySessionRow(idleMachine[i], session, i, now, onOpen)
                }
            }
        }

        // The drawer's spawn sheet: a fresh interactive agent on the laptop
        // helm. On the car host the sheet host paints it as a full page.
        if (spawnOpen) {
            TillerSheet(tr("Spawn agent"), { spawnOpen = false }) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    SheetRow(
                        title = tr("Claude session"),
                        sub = tr("a fresh interactive claude in tmux"),
                        glyph = { StrokeIcon(Glyph.Terminal, Palette.TextFaint, 13.dp) },
                        dry = spawning,
                    ) { spawn("claude") }
                    SheetRow(
                        title = tr("Codex session"),
                        sub = tr("a fresh interactive codex in tmux"),
                        glyph = { StrokeIcon(Glyph.Terminal, Palette.TextFaint, 13.dp) },
                        dry = spawning,
                    ) { spawn("codex") }
                    spawnError?.let { error ->
                        Text(
                            error,
                            color = Palette.TextFaint,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                }
            }
        }
    }
}

private fun ClaudeSession.matches(needle: String): Boolean =
    title.lowercase().contains(needle) ||
        (cwd ?: "").lowercase().contains(needle) ||
        (agentName ?: "").lowercase().contains(needle) ||
        (lastPrompt ?: "").lowercase().contains(needle)

// ------------------------------------------------------------------ header

/**
 * Wordmark left, search glyph right. The glyph opens the search field in the
 * same row (no second line, no motion); Escape or the close glyph clears the
 * query and folds it back. Both carry the one content-desc the flows key on.
 */
@Composable
private fun DrawerHeader(
    filter: TextFieldState,
    searching: Boolean,
    onSearch: () -> Unit,
    onCollapse: () -> Unit,
    animate: Boolean,
    progress: () -> Float,
) {
    val entrance = remember { MutableTransitionState(false).apply { targetState = true } }
    AnimatedVisibility(
        visibleState = entrance,
        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(220)) + slideInHorizontally(Motion.enterTween(260)) { -it / 5 }),
    ) {
        // The aurora (violet + blue) drifts behind the wordmark and fades into the glass; its alpha
        // is the drawer's swipe position, so it comes up as the drawer comes in (owner 2026-09-20).
        Row(
            verticalAlignment = Alignment.Bottom,
            modifier = Modifier
                .fillMaxWidth()
                .aurora(animate = animate, alpha = progress)
                .statusBarsPadding()
                .padding(start = 20.dp, end = 10.dp, top = 10.dp, bottom = 6.dp)
                .heightIn(min = 66.dp),
        ) {
            if (searching) {
                val focus = remember { FocusRequester() }
                LaunchedEffect(Unit) { focus.requestFocus() }
                BasicTextField(
                    state = filter,
                    lineLimits = TextFieldLineLimits.SingleLine,
                    textStyle = MaterialTheme.typography.bodyMedium.copy(color = MaterialTheme.colorScheme.onSurface),
                    cursorBrush = SolidColor(Palette.Mauve),
                    modifier = Modifier
                        .weight(1f)
                        .focusRequester(focus)
                        .onPreviewKeyEvent { event ->
                            if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) { onCollapse(); true } else false
                        }
                        .semantics { contentDescription = "Search threads + Claude history" },
                    decorator = { inner ->
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            StrokeIcon(Glyph.Search, Palette.TextFaint, 14.dp)
                            Spacer(Modifier.width(10.dp))
                            Box(Modifier.weight(1f)) {
                                if (filter.text.isEmpty()) {
                                    Text(
                                        tr("Search conversations"),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = Palette.TextGhost,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                inner()
                            }
                        }
                    },
                )
                HeaderGlyph(Glyph.Close, tr("Close search"), onCollapse)
            } else {
                Text(
                    "Tiller",
                    style = MaterialTheme.typography.headlineSmall.copy(fontSize = 24.sp, lineHeight = 30.sp),
                    color = Palette.Text,
                    modifier = Modifier.weight(1f).padding(bottom = 7.dp),
                )
                HeaderGlyph(Glyph.Search, "Search threads + Claude history", onSearch)
            }
        }
    }
}

@Composable
private fun HeaderGlyph(glyph: Glyph, description: String, onTap: () -> Unit) {
    Box(
        Modifier
            .size(44.dp)
            .semantics { contentDescription = description }
            .pressable { onTap() },
        contentAlignment = Alignment.Center,
    ) {
        StrokeIcon(glyph, Palette.TextDim, 16.dp)
    }
}

// --------------------------------------------------------------------- nav

/**
 * Three rows, 44 dp each: glyph in a 20 dp gutter, then the word. Nothing boxed (owner pick: board
 * nav). The first item of the drawer's list, so it scrolls away with the history.
 */
@Composable
private fun NavColumn(
    onHome: () -> Unit,
    onCalls: () -> Unit,
    onSettings: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(top = 2.dp, bottom = 4.dp)) {
        NavItem(Glyph.Home, tr("Devices"), description = "Devices", onTap = onHome)
        NavItem(Glyph.Phone, tr("Calls"), description = "Call recordings", onTap = onCalls)
        NavItem(Glyph.Gear, tr("Settings"), description = "Settings", onTap = onSettings)
    }
}

@Composable
private fun NavItem(
    glyph: Glyph,
    label: String,
    description: String,
    onTap: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .semantics { contentDescription = description }
            .pressable(scaleTo = 0.988f) { onTap() }
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) { StrokeIcon(glyph, Palette.TextDim, 14.dp) }
        Spacer(Modifier.width(12.dp))
        Text(
            label,
            style = MaterialTheme.typography.bodyLarge,
            color = Palette.Text,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

// ---------------------------------------------------------------- sections

/** Group word: lowercase JetBrains Mono in ghost — machine-ish structure, no caps (owner pick "monoglow"). */
@Composable
private fun SectionLabel(text: String, modifier: Modifier = Modifier) {
    Text(
        text.lowercase(),
        style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono(), letterSpacing = 0.sp),
        color = Palette.TextGhost,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 14.dp, bottom = 3.dp),
    )
}

@Composable
private fun DrawerNote(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
    )
}

/** "Laptop screen": the viewer fetches its own one-use link, so the row only opens it. */
@Composable
private fun LaptopScreenRow(onOpen: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 40.dp)
            .semantics { contentDescription = "Open the laptop screen" }
            .pressable { onOpen() }
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            tr("laptop screen"),
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
            color = Palette.TextGhost,
            modifier = Modifier.weight(1f),
        )
        StrokeIcon(Glyph.ChevronRight, Palette.TextGhost, 13.dp)
    }
}

// --------------------------------------------------------------- live rows

/**
 * One running agent, one line: `● nvx-71                 now`. The dot is the accent (busy pulses
 * while the drawer is open, idle is a still grey), a detached session is a hollow ring; the name is
 * machine text (mono), so is the age. The status word travels in the content description for
 * TalkBack and the flows ("nvx-71 · busy").
 */
@Composable
private fun LiveSessionRow(
    row: LiveRow,
    index: Int,
    current: Boolean,
    /** Whether the busy dot may pulse — callers key this on the drawer being open (see [DrawerRow]). */
    pulse: Boolean,
    offline: Boolean = false,
    waiting: Boolean = false,
    /** Whether the selected wash breathes (phone drawer, open). */
    animate: Boolean,
    /** Desktop only: raise the terminal window that heads this session. */
    onFocusTerminal: (() -> Unit)?,
    onTap: () -> Unit,
) {
    var visible by remember(row.id) { mutableStateOf(!EntranceMemory.firstAppearance("drawer-live-${row.id}")) }
    LaunchedEffect(row.id) {
        delay(40L + index.coerceAtMost(7) * 30)
        visible = true
    }
    val hoverSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() }
    val hovered by hoverSource.collectIsHoveredAsState()
    AnimatedVisibility(
        visible = visible,
        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + slideInHorizontally(Motion.enterTween(220)) { -it / 6 }),
    ) {
        val mono = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono(), letterSpacing = 0.sp)
        val cornerPx = with(androidx.compose.ui.platform.LocalDensity.current) { 10.dp.toPx() }
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 40.dp)
                .hoverable(hoverSource)
                .semantics(mergeDescendants = true) {
                    contentDescription = listOfNotNull(row.name, row.status, row.model).joinToString(" · ")
                }
                // pressable before the paint — see Motion.pressable.
                .pressable(scaleTo = 0.985f) { onTap() }
                .then(if (current) Modifier.auroraWash(animate = animate, cornerRadiusPx = cornerPx) else Modifier)
                .padding(horizontal = 12.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            LiveDot(busy = row.busy && !offline, detached = row.detached, pulse = pulse)
            Spacer(Modifier.width(10.dp))
            Text(
                row.name,
                fontFamily = Fonts.mono(),
                fontSize = 13.5.sp,
                lineHeight = 18.sp,
                color = if (current) Palette.Text else Palette.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            // Blocked on the owner: a prompt this app holds, or the registry's own `waiting`
            // ("waiting · permission"), which used to read as an idle grey row.
            val waitingLabel = if (row.waiting) row.status else if (waiting) STATUS_WAITING else null
            if (waitingLabel != null) Text(
                waitingLabel, style = mono, color = Palette.Accent, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 8.dp).widthIn(max = 168.dp),
            ) else if (row.model != null) Text(
                // Which model the agent runs on — the wrapper's name alone did not say (owner, 11-28 review).
                row.model, style = mono, color = Palette.TextGhost, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 8.dp).widthIn(max = 110.dp),
            )
            if (row.age.isNotEmpty()) {
                Spacer(Modifier.width(8.dp))
                Text(row.age, style = mono, color = Palette.TextGhost, maxLines = 1)
            }
            if (onFocusTerminal != null && (hovered || current)) {
                // The rail's Focus terminal: the compositor raises the ghostty window the server joined
                // to this session (design §6.1). Revealed on hover (or on the open session).
                Spacer(Modifier.width(4.dp))
                Box(
                    Modifier
                        .size(28.dp)
                        .semantics { contentDescription = "Focus terminal" }
                        .pressable { onFocusTerminal() },
                    contentAlignment = Alignment.Center,
                ) {
                    StrokeIcon(Glyph.Terminal, MaterialTheme.colorScheme.onSurfaceVariant, 13.dp)
                }
            }
        }
    }
}

/** 7 dp: accent (pulsing while busy), grey when idle, a hollow grey ring when detached. */
@Composable
private fun LiveDot(busy: Boolean, detached: Boolean, pulse: Boolean) {
    when {
        detached -> Box(Modifier.size(7.dp).border(1.4.dp, Color(0xFF6A6A6A), CircleShape))
        busy -> Box(Modifier.size(7.dp).glyphPulse(enabled = pulse).background(Palette.Accent, CircleShape))
        else -> Box(Modifier.size(7.dp).background(Color(0xFF4A4A4A), CircleShape))
    }
}

// ------------------------------------------------------------ history rows

/** One saved conversation: open on tap, rename/archive on long press. */
@Composable
private fun SavedThreadRow(
    thread: ThreadSummary,
    index: Int,
    session: HelmSession,
    now: Long,
    animate: Boolean,
    acting: Boolean,
    onAct: () -> Unit,
    onDismissAct: () -> Unit,
    onOpen: (String) -> Unit,
) {
    Column {
        DrawerRow(
            title = thread.title.ifEmpty { tr("Untitled") },
            waiting = thread.id in session.waitingThreadIds(),
            time = ago(thread.updatedAt, now),
            current = thread.id == session.chat.threadId,
            subdued = subduedSession(thread.updatedAt, now, thread.id == session.chat.threadId),
            animate = animate,
            index = index,
            onLongPress = {
                Haptics.tick()
                onAct()
            },
            onTap = { onOpen(thread.id) },
        )
        ActionStrip(
            visible = acting,
            thread = thread,
            session = session,
            dismiss = onDismissAct,
        )
    }
}

/**
 * "Older conversations": the next page of Hermes chats past what the drawer holds. The first
 * page used to be all there was — 40 rows, a third of them scheduled runs.
 */
@Composable
private fun OlderThreadsRow(session: HelmSession) {
    val scope = rememberCoroutineScope()
    Column {
        session.olderThreadsError?.let { DrawerNote(it) }
        Row(
            Modifier.fillMaxWidth().heightIn(min = 44.dp)
                .semantics { contentDescription = "Load older conversations" }
                .pressable { if (!session.olderThreadsLoading) scope.launch { session.loadOlderThreads() } }
                .padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                tr(if (session.olderThreadsLoading) "loading older conversations…" else "older conversations"),
                style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono()),
                color = Palette.TextGhost,
                modifier = Modifier.weight(1f),
            )
            if (session.olderThreadsLoading) RunSpinner(size = 12.dp, color = Palette.Mauve, strokeWidth = 1.5.dp)
            else StrokeIcon(Glyph.ChevronRight, Palette.TextGhost, 13.dp)
        }
    }
}

@Composable
private fun DrawerRow(
    title: String,
    time: String,
    waiting: Boolean = false,
    current: Boolean,
    index: Int,
    subdued: Boolean = false,
    animate: Boolean = false,
    onLongPress: (() -> Unit)? = null,
    onTap: () -> Unit,
) {
    var visible by remember(title) { mutableStateOf(!EntranceMemory.firstAppearance("drawer-$title")) }
    LaunchedEffect(title) {
        delay(40L + index.coerceAtMost(7) * 30)
        visible = true
    }
    AnimatedVisibility(
        visible = visible,
        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + slideInHorizontally(Motion.enterTween(220)) { -it / 6 }),
    ) {
        val cornerPx = with(androidx.compose.ui.platform.LocalDensity.current) { 10.dp.toPx() }
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 40.dp)
                // pressable before the paint — see Motion.pressable.
                .pressable(scaleTo = 0.985f, onLongClick = onLongPress) { onTap() }
                // The selected conversation sits on the aurora: violet → blue, breathing (owner pick).
                .then(if (current) Modifier.auroraWash(animate = animate, cornerRadiusPx = cornerPx) else Modifier)
                .padding(horizontal = 12.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                title,
                style = MaterialTheme.typography.bodyLarge,
                color = when { current -> Palette.Text; subdued -> Palette.TextGhost; else -> Palette.TextDim },
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (waiting) Text("waiting", style = MaterialTheme.typography.labelSmall, color = Palette.Accent, modifier = Modifier.padding(start = 8.dp))
            Spacer(Modifier.width(8.dp))
            Text(
                time,
                style = MaterialTheme.typography.labelSmall.copy(fontFamily = Fonts.mono(), letterSpacing = 0.sp),
                color = Palette.TextGhost,
            )
        }
    }
}

/** An idle Claude transcript from the machine store — search results only. */
@Composable
private fun HistorySessionRow(s: ClaudeSession, session: HelmSession, index: Int, now: Long, onOpen: (String) -> Unit) {
    DrawerRow(
        title = s.agentName?.takeIf { it.isNotBlank() } ?: s.title,
        time = ago(s.updatedAt, now),
        current = s.id == session.chat.threadId,
        subdued = subduedSession(s.updatedAt, now, s.id == session.chat.threadId),
        index = index,
        onTap = { onOpen(s.id) },
    )
}

/** Rename input + archive, unfolding under the long-pressed row. */
@Composable
private fun ActionStrip(
    visible: Boolean,
    thread: ThreadSummary,
    session: HelmSession,
    dismiss: () -> Unit,
) {
    AnimatedVisibility(
        visible = visible,
        enter = Motion.enterOrNone(fadeIn(Motion.enterTween(180)) + expandVertically(Motion.enterTween(220))),
        exit = Motion.exitOrNone(fadeOut(Motion.exitTween(120)) + shrinkVertically(Motion.exitTween(180))),
    ) {
        val name = rememberTextFieldState(thread.title)
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val shape = RoundedCornerShape(12.dp)
            Box(
                Modifier
                    .weight(1f)
                    .background(MaterialTheme.colorScheme.surfaceContainer, shape)
                    .ring(shape, MaterialTheme.colorScheme.outlineVariant),
            ) {
                BasicTextField(
                    state = name,
                    lineLimits = TextFieldLineLimits.SingleLine,
                    textStyle = MaterialTheme.typography.bodyMedium.copy(
                        color = MaterialTheme.colorScheme.onSurface,
                    ),
                    cursorBrush = SolidColor(Palette.Mauve),
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                )
            }
            Text(
                tr("Rename"),
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier
                    .pressable {
                        val newName = name.text.toString().trim()
                        if (newName.isNotEmpty()) session.rename(thread.id, newName)
                        dismiss()
                    }
                    .padding(horizontal = 6.dp, vertical = 9.dp),
            )
            Text(
                tr("Archive"),
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.error.copy(alpha = 0.9f),
                modifier = Modifier
                    .pressable {
                        session.archive(thread.id)
                        dismiss()
                    }
                    .padding(horizontal = 6.dp, vertical = 9.dp),
            )
        }
    }
}
