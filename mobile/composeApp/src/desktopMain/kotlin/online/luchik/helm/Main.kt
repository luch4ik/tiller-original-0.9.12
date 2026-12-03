package online.luchik.helm

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.type
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Window
import androidx.compose.ui.window.WindowPosition
import androidx.compose.ui.window.application
import androidx.compose.ui.window.rememberWindowState
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.withContext
import online.luchik.helm.state.ConnState
import online.luchik.helm.state.DeepLink
import online.luchik.helm.state.HelmSession
import online.luchik.helm.ui.Palette
import online.luchik.helm.ui.QuickComposer
import online.luchik.helm.ui.ShortcutAction
import online.luchik.helm.ui.Shortcuts
import online.luchik.helm.ui.TillerApp
import online.luchik.helm.ui.TillerTheme

/** Requests from a second launch, a `tiller://` link, or the shell. */
private val intents = MutableSharedFlow<String>(extraBufferCapacity = 16)

/** `tiller://thread/<id>` → thread:<id>; `--compose` → compose; bare launch → raise. */
internal fun normalizeIntent(arg: String): String? = when {
    arg == "--compose" || arg == "tiller://compose" || arg.startsWith("tiller://compose?") -> "compose"
    arg.startsWith("tiller://thread/") -> "thread:" + arg.removePrefix("tiller://thread/").trimEnd('/')
    arg == "tiller://voice" -> "voice"
    arg == "tiller://music" -> "music"
    arg == "raise" -> "raise"
    arg.startsWith("--") -> null
    else -> null
}

fun main(args: Array<String>) {
    val wanted = args.mapNotNull(::normalizeIntent).ifEmpty { listOf("raise") }
    if (SingleInstance.forward(wanted)) return
    DesktopHost.prepare()
    // Before the first stream connects, so it names this client (DesktopPresence takes over).
    OwnerPresence.watching.value = true
    DesktopStatus.installExitHook()
    SingleInstance.serve { line -> intents.tryEmit(line) }

    application {
        val http = remember { HttpClient(OkHttp) }
        val density = remember { Density(DesktopHost.uiScale(), 1f) }
        var session by remember { mutableStateOf<HelmSession?>(null) }
        var askOpen by remember { mutableStateOf(wanted.contains("compose")) }
        var raiseNonce by remember { mutableStateOf(0) }

        LaunchedEffect(Unit) {
            wanted.forEach { applyIntent(it, { askOpen = true }, { raiseNonce++ }) }
            intents.collect { applyIntent(it, { askOpen = true }, { raiseNonce++ }) }
        }

        // Presence for the bar: connection, waiting decisions, open thread.
        LaunchedEffect(session) {
            val live = session
            if (live == null) {
                DesktopStatus.write(DesktopStatus.Snapshot(false, 0, 0, null))
                return@LaunchedEffect
            }
            snapshotFlow {
                DesktopStatus.Snapshot(
                    connected = live.conn == ConnState.Online,
                    approvals = live.approvals.size,
                    clarifies = live.clarifies.size,
                    thread = live.chat.threadName?.takeIf { it.isNotBlank() }
                        ?: live.sessions.firstOrNull { it.id == live.chat.threadId }?.title,
                )
            }.collect { DesktopStatus.write(it) }
        }
        LaunchedEffect(Unit) {
            while (true) {
                delay(DesktopStatus.HEARTBEAT_MS)
                DesktopStatus.heartbeat()
            }
        }
        // Whether the owner is at this app (focus + recent input): the helm notifies the phone of a
        // turn's end only while nobody watches, and this stream stays open when nobody does.
        LaunchedEffect(Unit) { DesktopPresence.run() }

        // Live terminal threads carry no thread name; the session row's title
        // (the tmux session, or the thread's first line) names the window instead.
        val threadId = session?.chat?.threadId
        val title = "Tiller · " + (session?.chat?.threadName?.takeIf { it.isNotBlank() }
            ?: session?.sessions?.firstOrNull { it.id == threadId }?.title?.takeIf { it.isNotBlank() }
            ?: if (threadId == null) "new thread" else "conversation")
        val mainState = rememberWindowState(size = DpSize(900.dp, 1100.dp))
        Window(
            onCloseRequest = ::exitApplication,
            title = title,
            undecorated = true,
            state = mainState,
            onPreviewKeyEvent = ::routeKey,
        ) {
            LaunchedEffect(raiseNonce) {
                if (raiseNonce > 0) {
                    window.toFront()
                    withContext(Dispatchers.IO) { Hyprland.focusSelf() }
                }
            }
            CompositionLocalProvider(LocalDensity provides density) {
                TillerApp(http, onSession = { session = it })
            }
        }

        if (askOpen) {
            Window(
                onCloseRequest = { askOpen = false },
                title = "Tiller · Ask",
                undecorated = true,
                resizable = false,
                alwaysOnTop = true,
                state = rememberWindowState(
                    size = DpSize(640.dp, 132.dp),
                    position = WindowPosition(Alignment.Center),
                ),
                onPreviewKeyEvent = { event ->
                    if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) { askOpen = false; true } else false
                },
            ) {
                CompositionLocalProvider(LocalDensity provides density) { TillerTheme {
                    QuickComposer(
                        session = session,
                        modifier = Modifier.fillMaxSize().background(Palette.Canvas),
                        onClose = { askOpen = false },
                        onOpenHelm = { askOpen = false; raiseNonce++ },
                    )
                } }
            }
        }
    }
}

private fun applyIntent(intent: String, compose: () -> Unit, raise: () -> Unit) {
    when {
        intent == "compose" -> compose()
        intent.startsWith("thread:") -> { DeepLink.pendingThread.value = intent.removePrefix("thread:"); raise() }
        intent == "voice" -> { DeepLink.assistantUrl("tiller://voice"); raise() }
        intent == "music" -> { DeepLink.assistantUrl("tiller://music"); raise() }
        else -> raise()
    }
}

/** Window-level chords; anything unclaimed falls through to the focused field. */
private fun routeKey(event: KeyEvent): Boolean {
    if (event.type != KeyEventType.KeyDown) return false
    val ctrl = event.isCtrlPressed
    val shift = event.isShiftPressed
    val action: ShortcutAction = when {
        ctrl && !shift && event.key == Key.N -> ShortcutAction.NewThread
        ctrl && !shift && event.key == Key.B -> ShortcutAction.ToggleRail
        ctrl && !shift && event.key == Key.Period -> ShortcutAction.TogglePane
        ctrl && !shift && event.key == Key.K -> ShortcutAction.Palette
        ctrl && shift && event.key == Key.F -> ShortcutAction.FocusTerminal
        ctrl && shift && event.key == Key.L -> ShortcutAction.ToggleFollow
        ctrl && !shift && event.key == Key.Slash -> ShortcutAction.Keys
        ctrl && !shift && event.key == Key.DirectionUp -> ShortcutAction.PrevTurn
        ctrl && !shift && event.key == Key.DirectionDown -> ShortcutAction.NextTurn
        ctrl && !shift && event.key == Key.Enter -> ShortcutAction.AllowOnce
        !ctrl && event.key == Key.Escape -> ShortcutAction.Escape
        ctrl && !shift && event.key in digitKeys -> ShortcutAction.RailIndex(digitKeys.indexOf(event.key))
        else -> null
    } ?: return false
    return Shortcuts.fire(action)
}

private val digitKeys = listOf(Key.One, Key.Two, Key.Three, Key.Four, Key.Five, Key.Six, Key.Seven, Key.Eight, Key.Nine)
