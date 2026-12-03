package online.luchik.helm.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import online.luchik.helm.*
import online.luchik.helm.state.HelmSession
import online.luchik.helm.state.str
import online.luchik.helm.state.bool
import kotlin.math.ceil
import kotlin.time.TimeSource

/** Foreground-only STT, current Hermes chat, then system speech. */
@Composable
fun VoiceSheet(session: HelmSession, music: Boolean = false, autoStart: Boolean = false, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var job by remember { mutableStateOf<Job?>(null) }
    var phase by remember { mutableStateOf("Ready") }
    var detail by remember { mutableStateOf("") }
    var recordingProgress by remember { mutableStateOf(0f) }
    var recordingLevel by remember { mutableStateOf(0f) }
    var language by remember { mutableStateOf(Storage.get("voice.language") ?: "auto") }
    var autoListen by remember { mutableStateOf(false) }
    var ownsTurn by remember { mutableStateOf(false) }
    var modelPicker by remember { mutableStateOf(false) }
    var realtimeAvailable by remember { mutableStateOf(false) }
    var realtimeNote by remember { mutableStateOf("Checking realtime audio availability…") }
    LaunchedEffect(Unit) {
        try {
            val result = session.client.realtimeModels()
            realtimeAvailable = result.bool("available") == true
            realtimeNote = result.str("note") ?: "Realtime availability unknown."
        } catch (_: Exception) { realtimeNote = "Realtime audio is unavailable on this server. Hermes voice remains available." }
    }
    val epoch = remember { session.conversation }
    fun stop() {
        job?.cancel(); job = null
        Media.stopRecording(); AssistantPlatform.stopSpeaking()
        if (ownsTurn && session.conversation == epoch && session.chat.running) session.interrupt()
        ownsTurn = false
        phase = if (music) "Ready" else "Muted"
        recordingLevel = 0f
    }
    fun start() {
        val previousJob = job
        stop()
        job = scope.launch {
            previousJob?.join()
            try {
                if (!music) check(!session.chat.running && !session.attachmentSending && !session.chat.readOnly && session.pendingAttachments.isEmpty()) { "Finish the current turn and attachments before starting voice." }
                if (!music) check(session.chat.threadId?.startsWith("hermes-") ?: (session.model == null || session.model?.provider == "hermes")) { "Select a Hermes chat for voice conversation." }
                VoiceCall.end()
                phase = "Preparing microphone"
                detail = ""
                recordingProgress = 0f
                AssistantPlatform.releaseMicrophone()
                delay(250)
                do {
                    check(Media.startRecording()) { "Allow microphone access, then tap Start again." }
                    phase = if (music) "Listening for music" else "Listening"
                    val endpoint = SpeechEndpoint()
                    if (music) {
                        val started = TimeSource.Monotonic.markNow()
                        while (true) {
                            ensureActive()
                            val elapsed = started.elapsedNow().inWholeMilliseconds
                            recordingProgress = (elapsed / 10_000f).coerceIn(0f, 1f)
                            if (elapsed >= 10_000) break
                            recordingLevel = Media.recordingLevel().coerceIn(0f, 1f)
                            delay(minOf(100L, 10_000 - elapsed))
                        }
                        phase = "Finishing recording"
                    } else {
                        while (isActive) { delay(100); if (endpoint.sample(Media.recordingLevel())) break }
                    }
                    val bytes = Media.stopRecording()
                    check(bytes != null && (music || endpoint.heardSpeech)) { "No speech detected. Nothing was sent." }
                    if (music) {
                        phase = "Recognizing"
                        recordingLevel = 0f
                        val result = try { withTimeout(50_000) { session.client.recognizeMusic(bytes) } } finally { bytes.fill(0) }
                        detail = if (result.str("title") != null) listOfNotNull(result.str("title"), result.str("artist")).joinToString(" — ") else "No match. Try a clearer ten-second clip."
                        phase = "Ready"
                        break
                    }
                    phase = "Transcribing"
                    val text = usableTranscription(session.client.transcribe(bytes, online.luchik.helm.voice.recordingFilename(bytes, "voice"), session.sttModel.ifBlank { null }, language.takeUnless { it == "auto" })) ?: error("No speech detected. Nothing was sent.")
                    detail = text
                    phase = "Thinking"
                    val previous = session.chat.items.map { it.id }.toSet()
                    val accepted = CompletableDeferred<Unit>()
                    ownsTurn = true
                    session.send(text, onAccepted = { accepted.complete(Unit) }, onError = { accepted.completeExceptionally(IllegalStateException(it)) })
                    withTimeout(45_000) { accepted.await() }
                    withTimeout(240_000) { snapshotFlow { session.chat.running }.first { !it } }
                    ownsTurn = false
                    val reply = session.chat.items.lastOrNull { it.id !in previous && it.type == "agentMessage" && it.text.isNotBlank() }
                    check(reply != null && reply.turnStatus != "failed" && reply.turnStatus != "interrupted") { "No completed reply. Check the chat for an error or approval request." }
                    detail = reply.text
                    phase = "Speaking"
                    AssistantPlatform.speak(reply.text, speechLanguage(reply.text, language))
                } while (autoListen && isActive)
                phase = "Ready"
            } catch (timeout: TimeoutCancellationException) { phase = "Paused"; detail = if (music) "Music recognition timed out. No automatic retry; record another clip when ready." else "Voice timed out. Check the chat, then try again." }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) { phase = "Paused"; detail = error.message ?: "Voice unavailable." }
            finally { Media.stopRecording(); AssistantPlatform.stopSpeaking(); if (ownsTurn && session.conversation == epoch && session.chat.running) session.interrupt(); ownsTurn = false }
        }
    }
    // Opened by the music control, or asked for by the assistant: begin listening at
    // once so "what song is this?" needs no second tap. start() carries its own
    // guards, so a busy turn is reported in `detail` rather than fighting for the mic.
    LaunchedEffect(autoStart) { if (autoStart) start() }
    DisposableEffect(Unit) { onDispose { stop() } }
    val interruption = MediaLifecycle.interruptions
    LaunchedEffect(interruption) { if (interruption > 0) stop() }
    LaunchedEffect(session.conversation) { if (session.conversation != epoch) stop() }
    TillerSheet(if (music) "Recognize music" else "Voice conversation", { stop(); onDismiss() }) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(12.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text(tr(phase), style = MaterialTheme.typography.headlineSmall, color = Palette.Text)
            Text(tr(if (music) "Tap Start to record ten seconds and send the clip to Shazam for a song match." else "While listening, speech is sent automatically after a pause. Replies use your phone’s system voice. Leaving this screen stops the microphone."), color = Palette.TextFaint)
            if (music && phase == "Listening for music") {
                Text("${ceil(10 - recordingProgress * 10).toInt().coerceAtLeast(0)} seconds remaining", style = MaterialTheme.typography.titleMedium, color = Palette.Text)
                LinearProgressIndicator(progress = { recordingProgress }, modifier = Modifier.fillMaxWidth())
                Text("Microphone input", style = MaterialTheme.typography.labelMedium, color = Palette.TextFaint)
                LinearProgressIndicator(progress = { (recordingLevel * 4).coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
                Text("Keep the phone near the music. Closing or cancelling stops capture.", style = MaterialTheme.typography.bodySmall, color = Palette.TextFaint)
            }
            if (music && phase == "Recognizing") {
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                Text("Checking the recorded clip · microphone is off", color = Palette.TextFaint)
            }
            if (!music) {
                SheetRow(title = "Hermes voice model", sub = session.model?.let { routeTitle(it) } ?: "Hermes default") {
                    stop(); modelPicker = true
                }
                Text(tr(realtimeNote), color = Palette.TextFaint)
                VoiceBackgroundRow()
                OutlinedButton(enabled = realtimeAvailable, onClick = {
                    stop()
                    if (RealtimeVoice.supported) {
                        VoiceCall.startRequested.value = true
                        onDismiss()
                        return@OutlinedButton
                    }
                    scope.launch {
                        try { AssistantPlatform.openRealtimeVoice(session.client.realtimeLink(session.chat.threadId)) }
                        catch (error: Exception) { detail = error.message ?: "Realtime audio unavailable." }
                    }
                }) { Text(tr("Open realtime voice")) }
                SheetRow(title = "Spoken language", sub = when(language) { "he" -> "עברית"; "ru" -> "Русский"; "ar" -> "العربية"; "en" -> "English"; else -> "Automatic" }) {
                    val options = listOf("auto", "he", "ru", "en", "ar")
                    language = options[(options.indexOf(language) + 1) % options.size]
                    Storage.put("voice.language", language)
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(tr("Keep listening after replies"), modifier = Modifier.weight(1f), color = Palette.Text)
                    Switch(autoListen, { autoListen = it })
                }
            }
            if (detail.isNotBlank()) Surface(color = Palette.Raised, shape = androidx.compose.foundation.shape.RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (music) Text(if (phase == "Paused") "Could not recognize" else "Recognition result", style = MaterialTheme.typography.labelMedium, color = Palette.TextFaint)
                    Text(detail, style = if (music) MaterialTheme.typography.titleLarge else MaterialTheme.typography.bodyLarge, color = Palette.Text)
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Button(onClick = { start() }, enabled = phase in listOf("Ready", "Muted", "Paused", "Speaking")) {
                    Text(tr(if (phase == "Speaking") "Interrupt and speak" else "Start"))
                }
                OutlinedButton(onClick = { stop() }) { Text(tr(if (music) "Cancel" else "Mute")) }
                TextButton(onClick = { stop(); onDismiss() }) { Text(tr("Close")) }
            }
        }
    }
    if (modelPicker) ModelSheet(session) { modelPicker = false }
}
