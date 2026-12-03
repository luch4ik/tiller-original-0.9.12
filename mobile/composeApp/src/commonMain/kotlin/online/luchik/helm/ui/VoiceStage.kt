package online.luchik.helm.ui

import androidx.compose.animation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.*
import online.luchik.helm.*
import online.luchik.helm.state.HelmSession
import online.luchik.helm.voice.OrbSignal
import online.luchik.helm.voice.OrbState
import online.luchik.helm.voice.VoiceSocketCall
import online.luchik.helm.voice.parseRealtimeLink

/**
 * One live voice call per app. The composer glyph and the stage share this
 * state; the audio session itself is `RealtimeVoice` (native) and
 * `VoicePresentation` (its projection).
 */
object VoiceCall {
    val expanded = MutableStateFlow(false)
    val starting = MutableStateFlow(false)
    val error = MutableStateFlow<String?>(null)
    /** Set by a deep link or assistant intent: start as soon as a screen can. */
    val startRequested = MutableStateFlow(false)
    val model = MutableStateFlow<String?>(null)
    private var job: Job? = null
    private var bound: String? = null
    /** Models still worth trying if the chosen one is refused by the provider. */
    var fallbacks: List<String> = emptyList()
        private set
    /** The lanes this call's catalogue served over the socket, so a retry stays on its driver. */
    private var socketModels: Set<String> = emptySet()

    /** Voice is offered in every chat; a non-Hermes thread gets a new Hermes conversation for the call. */
    fun allowed(session: HelmSession): Boolean =
        !session.chat.readOnly && !session.chat.running && session.pendingAttachments.isEmpty() && !session.attachmentSending
    fun levels(): OrbSignal {
        val m = VoicePresentation.meter.value
        return OrbSignal(m.input, m.output, m.low, m.mid, m.high, m.inputLow, m.inputMid, m.inputHigh)
    }
    fun boundThread(): String? = bound

    fun start(session: HelmSession, scope: CoroutineScope, exactModel: String? = null) {
        if (starting.value || VoicePresentation.state.value.active) { expanded.value = true; return }
        if (!allowed(session)) { error.value = "Open a Hermes chat and finish pending text or attachments first."; return }
        error.value = null; starting.value = true
        // A Hermes thread hosts the call itself; from a Codex or Claude thread the
        // call opens a new Hermes conversation and switches to it.
        val startingThread = session.chat.threadId?.takeIf { it.startsWith("hermes-") }
        val epoch = session.conversation
        if (!RealtimeVoice.supported) {
            // No native transport here (desktop): use the labeled browser voice page.
            job = scope.launch {
                try {
                    val link = session.client.realtimeLink(startingThread)
                    check(session.conversation == epoch) { "Conversation changed. Open voice again." }
                    AssistantPlatform.openRealtimeVoice(link)
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { error.value = "Could not open browser voice. Try again." }
                finally { starting.value = false }
            }
            return
        }
        expanded.value = true
        job = scope.launch {
            try {
                val catalogue = withTimeoutOrNull(12_000) { session.client.realtimeModels() } ?: error("Voice availability timed out")
                val details = catalogue["modelDetails"]?.jsonArray.orEmpty().map { it.jsonObject }
                // The catalogue carries both transports, and a lane this platform
                // cannot open is a call that always fails -- so the picker offers
                // only the ones it can actually run, chosen by `transport` rather
                // than by model id.
                val transportOf = details.associate {
                    it["id"]?.jsonPrimitive?.content to it["transport"]?.jsonPrimitive?.content
                }
                val models = supportedVoiceModels(catalogue, RealtimeVoice.transports)
                val saved = exactModel ?: Storage.get("voice.realtime.model")
                VoiceCall.model.value = saved
                val model = selectedVoiceModel(catalogue, RealtimeVoice.transports, saved)
                    ?: error("The selected voice model is unavailable on this device. Choose a model in Settings.")
                VoiceCall.model.value = model
                fallbacks = models.filter { it != model }
                socketModels = models.filterTo(mutableSetOf()) { (transportOf[it] ?: "webrtc") == "websocket" }
                val link = session.client.realtimeLink(startingThread)
                val id = parseRealtimeLink(link).thread
                ensureActive()
                check(session.conversation == epoch) { "Conversation changed. Start voice again." }
                if (startingThread == null && id != null && id.matches(Regex("hermes-[a-zA-Z0-9_-]+"))) {
                    bound = id; session.openThread(id)
                } else {
                    check(session.conversation == epoch) { "Conversation changed. Start voice again." }
                    bound = startingThread
                }
                ensureActive()
                check(session.chat.threadId == bound && !session.chat.readOnly) { "Conversation changed. Start voice again." }
                // The lane decides the transport, not the platform: the catalogue
                // carries both kinds, and each is opened by the driver that speaks
                // it. Which ones a platform offers is already settled by the filter.
                if ((transportOf[model] ?: "webrtc") == "websocket") {
                    VoiceSocketCall.start(session.client, link, model, Storage.get("voice.language") ?: "auto", bound, scope)
                } else {
                    RealtimeVoice.start(link, model, Storage.get("voice.language") ?: "auto", Storage.get("voice.background") == "1")
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: Exception) { error.value = failure.message ?: "Voice could not start. Try again."; expanded.value = false }
            finally { starting.value = false }
        }
    }
    /**
     * The provider refused the chosen model: try the next healthy one on the
     * same thread, once per model. Returns whether a retry was started, so the
     * caller knows to keep the failure hidden until every lane has been tried.
     */
    fun retryWithNextModel(session: HelmSession, scope: CoroutineScope): Boolean {
        val next = fallbacks.firstOrNull() ?: return false
        fallbacks = fallbacks.drop(1)
        val thread = bound
        val epoch = session.conversation
        VoicePresentation.clear()
        starting.value = true; expanded.value = true
        job = scope.launch {
            try {
                val link = session.client.realtimeLink(thread)
                ensureActive()
                check(session.conversation == epoch && session.chat.threadId == thread) { "Conversation changed. Start voice again." }
                // Not saved as the owner's pick: a fallback is for this call, and the saved lane
                // is skipped only while the helm reports it failing.
                model.value = next
                // A retry stays on the same lane's transport, so it has to route
                // exactly as the first attempt did.
                if (next in socketModels) {
                    VoiceSocketCall.start(session.client, link, next, Storage.get("voice.language") ?: "auto", thread, scope)
                } else {
                    RealtimeVoice.start(link, next, Storage.get("voice.language") ?: "auto", Storage.get("voice.background") == "1")
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: Exception) { error.value = failure.message ?: "Voice could not start. Try again."; expanded.value = false }
            finally { starting.value = false }
        }
        return true
    }
    fun end() {
        job?.cancel(); starting.value = false
        // End before the screen's own scope is torn down: a socket call hands the
        // thread's spoken parts back over HTTP on the way out.
        VoiceSocketCall.end(); RealtimeVoice.end()
        expanded.value = false; bound = null; fallbacks = emptyList(); socketModels = emptySet()
    }
    fun dismissError() { error.value = null; VoicePresentation.clear(); bound = null }
}

/** The orb behaviour for the current call, including the 350 ms interruption snap. */
@Composable
fun rememberOrbState(): OrbState {
    val voice by VoicePresentation.state.collectAsState()
    val interruptedAt by VoicePresentation.interruptedAt.collectAsState()
    val starting by VoiceCall.starting.collectAsState()
    var snapping by remember { mutableStateOf(false) }
    LaunchedEffect(interruptedAt) {
        if (interruptedAt == 0L) return@LaunchedEffect
        snapping = true; delay(350); snapping = false
    }
    return if (starting && !voice.active) OrbState.Connecting else orbStateOf(voice, snapping)
}

private fun statusWord(phase: String, starting: Boolean, active: Boolean, working: Boolean = false): String = when {
    starting && !active -> "Connecting"
    phase == "Connecting…" -> "Connecting"
    working && phase != "Speaking" -> "Working"
    phase.startsWith("Workspace") -> "Thinking"
    else -> phase
}

/**
 * Live voice inside the conversation: a slim bar above the composer while
 * collapsed, live captions with two controls when open. There is no orb any
 * more (owner, 2026-09-20: "remove orb, make the glow home react to realtime
 * voice") — the room's glow is the call's presence and follows the voices.
 * Model and language live in Settings; a call just starts.
 */
@Composable
fun VoiceStage(session: HelmSession) {
    val scope = rememberCoroutineScope()
    val voice by VoicePresentation.state.collectAsState()
    val expanded by VoiceCall.expanded.collectAsState()
    val starting by VoiceCall.starting.collectAsState()
    val error by VoiceCall.error.collectAsState()
    val requested by VoiceCall.startRequested.collectAsState()
    val selectedModel by VoiceCall.model.collectAsState()
    val live = voice.active || starting
    // The glow follows the voices while the call is live (assistant speech most, the person's own voice a
    // little), re-lights at the start and the end, and marks an interruption.
    DisposableEffect(voice.active) {
        // Capture the key: by the time onDispose runs for the call that just ended, the live `voice.active`
        // is already false, so testing it there never let go of the glow — Glow.animating stayed true and the
        // root's frame loop woke every vsync for the rest of the process (~5 % idle CPU after each call;
        // AUDIT-2026-09-20 finding 5).
        val wasActive = voice.active
        if (wasActive) {
            online.luchik.helm.ui.fx.Glow.voice { val m = VoicePresentation.meter.value; online.luchik.helm.ui.fx.Glow.VoiceLevels(m.input, m.output) }
            online.luchik.helm.ui.fx.Glow.pulse(0.9f)
        }
        onDispose { if (wasActive) { online.luchik.helm.ui.fx.Glow.voice(null); online.luchik.helm.ui.fx.Glow.pulse(0.7f) } }
    }
    val interruptedAt by VoicePresentation.interruptedAt.collectAsState()
    LaunchedEffect(interruptedAt) { if (interruptedAt != 0L) online.luchik.helm.ui.fx.Glow.pulse(0.6f) }
    // A call that ended on its own leaves its reason in the phase ("Voice connection lost…").
    // Show it like a start error instead of vanishing silently.
    val endedWith = voice.phase.takeIf { !voice.active && it !in setOf("Ready", "Conversation ended", "Listening", "Muted", "Thinking", "Speaking", "Connecting…") && !it.startsWith("Voice paused") }
    LaunchedEffect(endedWith) {
        if (endedWith == null || VoiceCall.error.value != null || VoiceCall.boundThread() == null) return@LaunchedEffect
        // A provider refusal is a lane's fault, not the user's: move down the
        // fallback list exactly as the web client does. A connection that died
        // mid-call, or a lane that answered and then hung up, is not retried.
        val refused = endedWith.contains("unavailable", ignoreCase = true) ||
            endedWith.contains("rejected", ignoreCase = true) ||
            endedWith.contains("rate-limited", ignoreCase = true)
        if (refused && VoiceCall.retryWithNextModel(session, scope)) return@LaunchedEffect
        VoiceCall.error.value = endedWith
    }
    LaunchedEffect(requested) { if (requested) { VoiceCall.startRequested.value = false; VoiceCall.start(session, scope) } }
    LaunchedEffect(Unit) {
        VoicePresentation.expandRequested.collect { if (it) { VoiceCall.expanded.value = true; VoicePresentation.expandRequested.value = false } }
    }
    // Leaving the conversation ends its call; adopting the thread the call created does not.
    LaunchedEffect(session.chat.threadId, session.restoringThread) {
        if (session.restoringThread) return@LaunchedEffect
        val bound = VoiceCall.boundThread()
        if (bound != null && session.chat.threadId != bound) VoiceCall.end()
    }
    DisposableEffect(session.client) {
        onDispose {
            // The user-started Android microphone service owns an opted-in background call.
            // Activity recreation is not a hang-up; the service guards workspace identity.
            if (!RealtimeVoice.backgroundActive) VoiceCall.end()
        }
    }
    // A workspace tool call collapses the stage to its bar, so the conversation underneath shows the work.
    val working = voice.working > 0
    LaunchedEffect(working) { if (working) VoiceCall.expanded.value = false }
    if (!live && error == null) return
    val status = statusWord(voice.phase, starting, voice.active, working)
    val captions = voice.captions.takeLast(6)
    if (!live) {
        Surface(color = Palette.Raised, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Voice could not connect", style = MaterialTheme.typography.titleMedium, color = Palette.Text)
                Text(error ?: "", style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                Button(onClick = { VoiceCall.start(session, scope, selectedModel) }, enabled = VoiceCall.allowed(session), modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Retry same model") }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(onClick = { online.luchik.helm.state.DeepLink.requestUi("settings", "open") }) { Text("Settings") }
                    TextButton(onClick = { VoiceCall.dismissError() }) { Text("Dismiss") }
                }
            }
        }
        return
    }
    AnimatedContent(
        targetState = expanded,
        transitionSpec = { Motion.contentOrNone((fadeIn(Motion.enterTween(180)) + expandVertically(Motion.enterTween(220))).togetherWith(fadeOut(Motion.exitTween(120)) + shrinkVertically(Motion.exitTween(160)))) },
        label = "voice-stage",
    ) { open ->
        if (open) {
            Surface(color = Palette.Raised, shape = RoundedCornerShape(24.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)) {
                Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(status, style = MaterialTheme.typography.labelMedium, color = Palette.TextFaint, modifier = Modifier.weight(1f).padding(start = 4.dp).semantics { liveRegion = LiveRegionMode.Polite })
                        TextButton(onClick = { VoiceCall.expanded.value = false }) { Text("Collapse", color = Palette.TextFaint) }
                    }
                    selectedModel?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = Palette.TextFaint, modifier = Modifier.fillMaxWidth().padding(start = 4.dp)) }
                    VoiceSignalMeters(voice.muted)
                    // The box grows with the text up to its cap, then scrolls and follows the newest line.
                    val scroll = rememberScrollState()
                    LaunchedEffect(scroll) { snapshotFlow { scroll.maxValue }.collect { scroll.scrollTo(it) } }
                    Column(Modifier.fillMaxWidth().heightIn(min = 96.dp, max = 320.dp).verticalScroll(scroll), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (captions.isEmpty()) Text(if (starting || voice.phase == "Connecting…") "Connecting audio. The microphone meter shows when input is arriving." else "Say something. Your words and Tiller’s reply appear here. You can interrupt at any time.", style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
                        for (caption in captions) {
                            Text(caption.speaker, style = MaterialTheme.typography.labelSmall, color = Palette.TextFaint, modifier = Modifier.padding(top = 8.dp))
                            Text(
                                caption.text + if (caption.interrupted) " · interrupted" else "",
                                style = MaterialTheme.typography.bodyLarge.copy(textDirection = TextDirection.Content),
                                color = if (caption.speaker == "You") Palette.TextFaint else Palette.Text,
                            )
                        }
                    }
                    if (working) Text(
                        voice.progress ?: "Working in the conversation below…",
                        style = MaterialTheme.typography.bodySmall.copy(textDirection = TextDirection.Content), color = Palette.TextFaint,
                        modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 4.dp, bottom = 6.dp)) {
                        // One button for both drivers: whichever call is live is
                        // the one that answers, and the other is a no-op.
                        OutlinedButton(onClick = { RealtimeVoice.toggleMute(); VoiceSocketCall.toggleMute() }) { Text(if (voice.muted) "Unmute" else "Mute") }
                        if (voice.responding || voice.phase == "Speaking") OutlinedButton(onClick = { RealtimeVoice.interrupt(); VoiceSocketCall.interrupt() }) { Text("Interrupt") }
                        Button(onClick = { VoiceCall.end() }) { Text("End") }
                    }
                }
            }
        } else {
            Surface(color = Palette.Raised, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)) {
                Row(Modifier.padding(start = 8.dp, end = 6.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Row(
                        Modifier.weight(1f).semantics { contentDescription = "Expand voice" }.pressable { VoiceCall.expanded.value = true },
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            buildString { append(status); (voice.progress?.takeIf { working } ?: captions.lastOrNull()?.text)?.let { append(" · "); append(it) } },
                            style = MaterialTheme.typography.bodySmall.copy(textDirection = TextDirection.Content), color = Palette.TextFaint,
                            maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                    }
                    TextButton(onClick = { VoiceCall.end() }) { Text("End") }
                }
            }
        }
    }
}

@Composable
private fun VoiceSignalMeters(muted: Boolean) {
    val meter by VoicePresentation.meter.collectAsState()
    Row(Modifier.fillMaxWidth().padding(vertical = 10.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(if (muted) "Microphone muted" else "Microphone input", style = MaterialTheme.typography.labelSmall, color = Palette.TextFaint)
            LinearProgressIndicator(progress = { if (muted) 0f else meter.input.coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text("Tiller audio output", style = MaterialTheme.typography.labelSmall, color = Palette.TextFaint)
            LinearProgressIndicator(progress = { meter.output.coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
        }
    }
}

private val voiceLanguages = listOf("auto" to "Automatic · multilingual", "he" to "עברית", "en" to "English", "ru" to "Русский", "ar" to "العربية", "es" to "Español", "fr" to "Français", "de" to "Deutsch", "it" to "Italiano", "pt" to "Português", "uk" to "Українська")

/** Settings rows: which voice model and spoken language the next call uses. */
@Composable
fun VoiceModelRow(session: HelmSession) {
    var models by remember { mutableStateOf(emptyList<Pair<String, String>>()) }
    var model by remember { mutableStateOf(Storage.get("voice.realtime.model") ?: "") }
    var open by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    LaunchedEffect(session.client) {
        loading = true
        runCatching { session.client.realtimeModels() }.onSuccess { result ->
            val details = result["modelDetails"]?.jsonArray.orEmpty().map { it.jsonObject }
            models = supportedVoiceModels(result,
                if (RealtimeVoice.supported) RealtimeVoice.transports else setOf("webrtc", "websocket")).map { id ->
                val row = details.find { it["id"]?.jsonPrimitive?.content == id }
                val label = row?.get("label")?.jsonPrimitive?.content ?: id.replace("gpt-", "GPT ").replace('-', ' ')
                id to (label + if (row?.get("health")?.jsonObject?.get("status")?.jsonPrimitive?.content == "failed") " · last connection failed" else "")
            }
            if (model.isBlank()) model = models.firstOrNull()?.first.orEmpty()
        }
        loading = false
    }
    val carMenu = LocalCarPicker.current
    val inCar = LocalSheetHost.current == SheetHost.Car
    Box {
        SettingRow(
            label = tr("Voice model"),
            value = models.find { it.first == model }?.second
                ?: if (loading) tr("Checking…") else if (model.isNotBlank()) "$model · ${tr("Unavailable")}" else tr("Unavailable"),
            mono = true,
            disclosure = models.isNotEmpty(),
            onTap = {
                if (models.isEmpty()) return@SettingRow
                // The car display rejects popup windows (see SheetHost): the
                // picker opens as a hosted TillerSheet page there instead.
                if (inCar) {
                    carMenu.open(CarPickerSpec(
                        tr("Voice model"),
                        models.map { (id, title) -> CarPickerOption(id, title) },
                        selected = model,
                        onPick = { id ->
                            model = id
                            Storage.put("voice.realtime.model", id)
                        },
                    ))
                } else open = true
            },
        )
        if (!inCar) DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = Palette.Raised, tonalElevation = 0.dp) {
            models.forEach { (id, title) -> DropdownMenuItem(text = { Text(title) }, onClick = { model = id; Storage.put("voice.realtime.model", id); open = false }) }
        }
    }
}

@Composable
fun VoiceLanguageRow() {
    var language by remember { mutableStateOf(Storage.get("voice.language") ?: "auto") }
    var open by remember { mutableStateOf(false) }
    val carMenu = LocalCarPicker.current
    val inCar = LocalSheetHost.current == SheetHost.Car
    Box {
        SettingRow(
            label = tr("Spoken language"),
            value = voiceLanguages.find { it.first == language }?.second ?: language,
            disclosure = true,
            onTap = {
                if (inCar) {
                    carMenu.open(CarPickerSpec(
                        tr("Spoken language"),
                        voiceLanguages.map { (id, title) -> CarPickerOption(id, title) },
                        selected = language,
                        onPick = { id ->
                            language = id
                            Storage.put("voice.language", id)
                        },
                    ))
                } else open = true
            },
        )
        if (!inCar) DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = Palette.Raised, tonalElevation = 0.dp) {
            voiceLanguages.forEach { (id, title) -> DropdownMenuItem(text = { Text(title) }, onClick = { language = id; Storage.put("voice.language", id); open = false }) }
        }
    }
}

@Composable
fun VoiceBackgroundRow() {
    var background by remember { mutableStateOf(Storage.get("voice.background") == "1") }
    if (appPlatform() != "android") return
    SettingRow(label = tr("Continue outside app / screen off"), switch = background) {
        background = !background; Storage.put("voice.background", if (background) "1" else "0")
    }
    Text("Applies to calls you start next. Replies remain audible; use Stop voice in the notification to end.",
        color = Palette.TextFaint, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 12.dp))
}
