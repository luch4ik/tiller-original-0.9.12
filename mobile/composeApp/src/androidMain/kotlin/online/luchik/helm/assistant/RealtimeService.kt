package online.luchik.helm.assistant

import android.app.*
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.*
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import online.luchik.helm.*
import org.webrtc.*
import org.webrtc.audio.JavaAudioDeviceModule
import online.luchik.helm.voice.ProjectedAudioInput
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit

internal data class RealtimeLaunch(val base: String, val ticket: String, val models: List<String>, val model: String = "", val background: Boolean = false, val thread: String? = null, val failedModels: Set<String> = emptySet(), val language: String = "auto", val pairing: String? = online.luchik.helm.state.Pairing.id()) {
    override fun toString() = "RealtimeLaunch(ticket=redacted)"
    companion object {
        fun parse(link: String): RealtimeLaunch {
            val uri = Uri.parse(link)
            val base = Storage.get("url")?.trimEnd('/') ?: error("Workspace unavailable")
            require(link.substringBefore('#') == base + "/voice.html" && uri.scheme == "https")
            val args = Uri.parse("https://local/?" + uri.encodedFragment)
            val ticket = args.getQueryParameter("ticket") ?: error("Missing ticket")
            val models = args.getQueryParameter("models")?.split(',')?.filter { it.isNotBlank() }.orEmpty()
            require(ticket.length == 64 && models.isNotEmpty())
            val failed = runCatching {
                Json.parseToJsonElement(args.getQueryParameter("details") ?: "[]").jsonArray.mapNotNull { detail ->
                    val row = detail.jsonObject
                    row["id"]?.jsonPrimitive?.content?.takeIf { row["health"]?.jsonObject?.get("status")?.jsonPrimitive?.content == "failed" }
                }.toSet()
            }.getOrDefault(emptySet())
            return RealtimeLaunch(base, ticket, models, thread = args.getQueryParameter("thread"), failedModels = failed)
        }
    }
}

/** Explicit, ten-minute microphone session. Never boot-started or sticky. */
private class VoiceConnectionException(message: String) : Exception(message)

/** How long an ICE DISCONNECTED may last before the call is given up (a network handoff usually heals sooner). */
private const val ICE_DISCONNECT_GRACE_MS = 8_000L

class RealtimeService : Service() {
    companion object {
        internal var pending: RealtimeLaunch? = null
        private var instance: RealtimeService? = null
        var status = "Ready"; private set
        val active get() = instance != null || pending != null
        val backgroundAllowed get() = instance?.launch?.background ?: pending?.background ?: false
        fun interrupt() { instance?.interruptOutput() }
        fun toggleMute() { instance?.let { service -> service.muted = !service.muted; service.track?.setEnabled(!service.muted); VoicePresentation.mute(service.muted); service.update(if (service.muted) "Muted" else "Listening") } }
    }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).callTimeout(130, TimeUnit.SECONDS).build()
    private var launch: RealtimeLaunch? = null
    private var peer: PeerConnection? = null
    private var factory: PeerConnectionFactory? = null
    private var source: AudioSource? = null
    private var track: AudioTrack? = null
    private var channel: DataChannel? = null
    private var audio: JavaAudioDeviceModule? = null
    private var focus: AudioFocusRequest? = null
    private var wake: PowerManager.WakeLock? = null
    private var callToken: String? = null
    private var pairing: String? = null
    @Volatile private var muted = false
    private var projectedInput: ProjectedAudioInput? = null
    private var ended = false
    private var turn = 0L
    private var previousMode = AudioManager.MODE_NORMAL
    private var ownsAudioMode = false
    @Volatile private var inputMeter = 0f
    @Volatile private var outputMeter = 0f
    @Volatile private var brightness = 0f
    @Volatile private var low = 0f
    @Volatile private var mid = 0f
    @Volatile private var high = 0f
    @Volatile private var inLow = 0f // bands of the user's own voice
    @Volatile private var inMid = 0f
    @Volatile private var inHigh = 0f
    private val executed = mutableSetOf<String>()
    /** Responses that carried a tool call: their spoken text is not a direct answer. */
    private val toolResponses = mutableSetOf<String>()
    private suspend fun get(path: String): JsonObject = withContext(Dispatchers.IO) {
        val base = launch?.base ?: error("Call ended")
        http.newBuilder().callTimeout(8, TimeUnit.SECONDS).build().newCall(Request.Builder().url(base + path).get().build()).execute().use { response ->
            check(response.isSuccessful) { "Progress unavailable" }
            Json.parseToJsonElement(response.body?.string()?.take(128_000) ?: error("Empty response")).jsonObject
        }
    }
    /** File a direct exchange so the thread keeps it after the call. */
    private val transcript = java.util.Collections.synchronizedList(mutableListOf<JsonObject>())
    private fun file(role: String, text: String) {
        val token = callToken ?: return
        val entry = buildJsonObject { put("id", java.util.UUID.randomUUID().toString()); put("role", role); put("text", text.take(8000)) }
        synchronized(transcript) { if (transcript.size < 400) transcript.add(entry) }
        scope.launch {
            runCatching { post("/api/realtime/transcript", buildJsonObject { put("callToken", token); for ((key, value) in entry) put(key, value) }) }
        }
    }
    private suspend fun post(path: String, body: JsonObject): JsonObject = withContext(Dispatchers.IO) {
        val base = launch?.base ?: error("Call ended")
        val request = Request.Builder().url(base + path).post(body.toString().toRequestBody("application/json".toMediaType())).build()
        http.newBuilder().callTimeout(if (path.endsWith("/call")) 25 else 130, TimeUnit.SECONDS).build().newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                // Never expose raw provider bodies, credentials, or transcripts.
                val code = response.code
                val reason = when (code) {
                    401 -> "Voice session expired. Tap Retry for a fresh session."
                    403 -> "This workspace cannot access the selected voice model. Choose another model."
                    429 -> "Voice is busy or rate-limited. Wait a moment, then tap Retry."
                    502, 503 -> "Selected voice model is unavailable (HTTP $code). Choose another model or retry later. No model was substituted."
                    else -> "Voice request failed (HTTP $code). Tap Retry."
                }
                throw VoiceConnectionException(reason)
            }
            if (response.code == 204) return@use buildJsonObject {}
            val value = response.body ?: error("Empty response")
            val buffer = okio.Buffer()
            var total = 0L
            while (true) {
                val count = value.source().read(buffer, 8192)
                if (count == -1L) break
                total += count; check(total <= 128_000) { "Voice response too large" }
            }
            Json.parseToJsonElement(buffer.readUtf8()).jsonObject
        }
    }
    private suspend fun sdp(action: (SdpObserver) -> Unit): SessionDescription? {
        val result = CompletableDeferred<SessionDescription?>()
        action(object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription?) { result.complete(sdp) }
            override fun onSetSuccess() { result.complete(null) }
            override fun onCreateFailure(error: String?) { result.completeExceptionally(IllegalStateException("SDP creation failed")) }
            override fun onSetFailure(error: String?) { result.completeExceptionally(IllegalStateException("SDP negotiation failed")) }
        })
        return result.await()
    }
    private suspend fun connect(config: RealtimeLaunch) {
        val carAudio = CarHostState.createAudio()
        if (carAudio != null) {
            projectedInput = ProjectedAudioInput(carAudio) { reason -> scope.launch { finishCall(reason) } }
            projectedInput!!.start()
        }
        val manager = getSystemService(AudioManager::class.java)
        if (carAudio == null) {
            previousMode = manager.mode
            check(previousMode == AudioManager.MODE_NORMAL)
            focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                // Only a permanent loss ends the call. Transient losses and ducking (a notification
                // chime, a game in the background re-requesting focus) used to kill the call within
                // seconds of starting — that is what "the call just vanished" looked like.
                .setOnAudioFocusChangeListener { change ->
                    android.util.Log.w("TillerRealtime", "audio focus change=" + change)
                    if (change == AudioManager.AUDIOFOCUS_LOSS) scope.launch { finishCall("Voice interrupted by another audio session") }
                }.build()
            check(manager.requestAudioFocus(focus!!) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
            manager.mode = AudioManager.MODE_IN_COMMUNICATION
            ownsAudioMode = true
        }
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(this).createInitializationOptions())
        audio = JavaAudioDeviceModule.builder(this)
            .apply {
                projectedInput?.let { input ->
                    setInputSampleRate(16_000)
                    setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                    setAudioBufferCallback { buffer, format, channels, rate, _, _ ->
                        input.read(buffer, format, channels, rate, muted)
                    }
                }
            }
            .setSamplesReadyCallback { samples ->
                inputMeter = pcmVoiceMeter(samples.data).first
                val bands = pcmVoiceBands(samples.data, samples.sampleRate); inLow = bands.first; inMid = bands.second; inHigh = bands.third
            }
            .setPlaybackSamplesReadyCallback { samples ->
                val meter = pcmVoiceMeter(samples.data); outputMeter = meter.first; brightness = meter.second
                val bands = pcmVoiceBands(samples.data, samples.sampleRate); low = bands.first; mid = bands.second; high = bands.third
            }.createAudioDeviceModule().also { if (projectedInput != null) it.setAudioRecordEnabled(false) }
        scope.launch {
            while (isActive && !ended) {
                VoicePresentation.meter.value = VoiceMeter(if (muted) 0f else inputMeter, outputMeter, brightness, low, mid, high,
                    if (muted) 0f else inLow, if (muted) 0f else inMid, if (muted) 0f else inHigh)
                delay(50)
            }
        }
        factory = PeerConnectionFactory.builder().setAudioDeviceModule(audio).createPeerConnectionFactory()
        val connected = CompletableDeferred<Unit>()
        val observer = object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            // DISCONNECTED is often a WiFi↔cellular handoff that ICE heals by itself within seconds;
            // only FAILED, or a disconnect that outlives the grace, ends the call.
            var disconnectGrace: kotlinx.coroutines.Job? = null
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                when (state) {
                    PeerConnection.IceConnectionState.FAILED -> { disconnectGrace?.cancel(); scope.launch { finishCall("Voice connection lost") } }
                    PeerConnection.IceConnectionState.DISCONNECTED -> if (disconnectGrace?.isActive != true) {
                        disconnectGrace = scope.launch { delay(ICE_DISCONNECT_GRACE_MS); finishCall("Voice connection lost") }
                    }
                    PeerConnection.IceConnectionState.CONNECTED, PeerConnection.IceConnectionState.COMPLETED -> disconnectGrace?.cancel()
                    else -> {}
                }
            }
            override fun onIceConnectionReceivingChange(value: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidate(candidate: IceCandidate?) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onDataChannel(channel: DataChannel?) {}
            override fun onRenegotiationNeeded() {}
        }
        peer = factory!!.createPeerConnection(PeerConnection.RTCConfiguration(emptyList()).apply { sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN }, observer) ?: error("WebRTC unavailable")
        source = factory!!.createAudioSource(MediaConstraints())
        track = factory!!.createAudioTrack("tiller-mic", source)
        peer!!.addTrack(track, listOf("tiller"))
        channel = peer!!.createDataChannel("oai-events", DataChannel.Init())
        channel!!.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(value: Long) {}
            override fun onStateChange() { if (channel?.state() == DataChannel.State.CLOSED) scope.launch { finishCall("Voice connection closed") } }
            override fun onMessage(buffer: DataChannel.Buffer?) {
                if (buffer == null || buffer.binary || buffer.data.remaining() > 128_000) return
                val bytes = ByteArray(buffer.data.remaining()); buffer.data.get(bytes)
                val event = runCatching { Json.parseToJsonElement(bytes.decodeToString()).jsonObject }.getOrNull() ?: return
                scope.launch {
                    if (ended) return@launch
                    val type = event["type"]?.jsonPrimitive?.content
                    if (type == "input_audio_buffer.speech_started") {
                        turn++
                        val snapshot = VoicePresentation.state.value
                        if (snapshot.responding || snapshot.phase == "Speaking") VoicePresentation.interrupted(System.currentTimeMillis())
                    }
                    VoicePresentation.event(event)
                    val transcript = event["transcript"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                    if (type == "conversation.item.input_audio_transcription.completed" && transcript != null) file("user", transcript)
                    if ((type == "response.output_audio_transcript.done" || type == "response.audio_transcript.done") && transcript != null &&
                        event["response_id"]?.jsonPrimitive?.contentOrNull !in toolResponses) file("assistant", transcript)
                    when (event["type"]?.jsonPrimitive?.content) {
                        "session.created" -> { connected.complete(Unit); update("Listening") }
                        "response.created", "response.done" -> update(VoicePresentation.state.value.phase)
                        "input_audio_buffer.speech_started" -> update("Listening")
                        "input_audio_buffer.speech_stopped" -> update("Thinking")
                        "output_audio_buffer.started" -> update("Speaking")
                        "output_audio_buffer.stopped", "output_audio_buffer.cleared" -> update(if (muted) "Muted" else "Listening")
                        "error" -> {
                            val code = event["error"]?.jsonObject?.get("code")?.jsonPrimitive?.content
                                ?.takeIf { it.matches(Regex("[a-zA-Z0-9_-]{1,80}")) } ?: "unknown"
                            if (code == "response_cancel_not_active") return@launch
                            // Codes only: never log upstream messages, speech, or credentials.
                            android.util.Log.w("TillerRealtime", "Provider error code=" + code)
                            finishCall("Voice provider error ($code). Tap Retry; no model was substituted.")
                        }
                        "response.function_call_arguments.done" -> workspaceTurn(event)
                    }
                }
            }
        })
        val offer = sdp { peer!!.createOffer(it, MediaConstraints()) } ?: error("Missing offer")
        sdp { peer!!.setLocalDescription(it, offer) }
        val response = post("/api/realtime/call", buildJsonObject {
            put("ticket", config.ticket); put("model", config.model); put("sdp", offer.description)
            put("language", config.language)
        })
        callToken = response["callToken"]?.jsonPrimitive?.content
        sdp { peer!!.setRemoteDescription(it, SessionDescription(SessionDescription.Type.ANSWER, response["sdp"]!!.jsonPrimitive.content)) }
        connected.await()
    }
    private fun send(event: JsonObject) {
        if (!ended && channel?.state() == DataChannel.State.OPEN) channel?.send(DataChannel.Buffer(ByteBuffer.wrap(event.toString().encodeToByteArray()), false))
    }
    private fun interruptOutput() {
        if (ended || channel?.state() != DataChannel.State.OPEN) return
        turn++
        VoicePresentation.interrupted(System.currentTimeMillis())
        if (VoicePresentation.state.value.responding) send(buildJsonObject { put("type", "response.cancel") })
        // OpenAI WebRTC owns playout and truncation; never estimate audio_end_ms.
        send(buildJsonObject { put("type", "output_audio_buffer.clear") })
        VoicePresentation.event(buildJsonObject { put("type", "input_audio_buffer.speech_started") })
        update(VoicePresentation.state.value.phase)
    }
    private suspend fun workspaceTurn(event: JsonObject) {
        if (event["name"]?.jsonPrimitive?.content != "workspace_assistant") return
        val id = event["call_id"]?.jsonPrimitive?.content ?: return
        if (executed.size >= 50 || !executed.add(id)) return
        val text = runCatching { Json.parseToJsonElement(event["arguments"]!!.jsonPrimitive.content).jsonObject["text"]!!.jsonPrimitive.content }.getOrNull() ?: return
        event["response_id"]?.jsonPrimitive?.contentOrNull?.let { toolResponses.add(it) }
        val requestedTurn = turn
        update("Thinking")
        // The orb turns to Working and the stage yields to the conversation, where the run streams.
        VoicePresentation.working(+1)
        // A long run is narrated: the agent's own commentary as it lands, a short
        // "still working" if there is none. Never over the user's speech.
        val narration = scope.launch {
            val spoken = mutableSetOf<String>(); var idleTicks = 0
            while (isActive) {
                delay(6_000)
                val snapshot = VoicePresentation.state.value
                if (ended || snapshot.responding || snapshot.phase == "Speaking" || requestedTurn != turn) continue
                var note = ""
                runCatching {
                    val progress = get("/api/realtime/workspace-progress?callToken=" + callToken + "&callId=" + id)
                    if (progress["done"]?.jsonPrimitive?.booleanOrNull == true) return@launch
                    note = progress["progress"]?.jsonArray?.map { it.jsonPrimitive.content }?.firstOrNull { it !in spoken } ?: ""
                }
                if (note.isNotEmpty()) { spoken.add(note); VoicePresentation.progress(note) } else if (++idleTicks != 2) continue
                val current = VoicePresentation.state.value
                if (ended || current.responding || requestedTurn != turn) continue
                val instructions = if (note.isNotEmpty()) "The workspace assistant reports progress: \"" + note.take(600).replace('"', '\'') + "\". Tell the user in one short spoken sentence, in their language."
                    else "You are still waiting for the workspace assistant. Say one short sentence, in the user's language, that you are still on it."
                send(buildJsonObject { put("type", "response.create"); putJsonObject("response") { put("tool_choice", "none"); put("instructions", instructions) } })
            }
        }
        val output = try {
            post("/api/realtime/workspace-turn", buildJsonObject { put("callToken", callToken); put("callId", id); put("text", text) })["output"]?.jsonPrimitive?.content ?: "Check the conversation in Tiller."
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { "Workspace request could not complete here. Check the conversation before retrying." }
        finally { narration.cancel(); VoicePresentation.working(-1) }
        send(buildJsonObject { put("type", "conversation.item.create"); putJsonObject("item") { put("type", "function_call_output"); put("call_id", id); put("output", output) } })
        // Keep the tool result in context, but never speak an obsolete result over a newer turn.
        if (requestedTurn == turn) {
            send(buildJsonObject { put("type", "response.create"); putJsonObject("response") { put("tool_choice", "none") } })
            if (!ended) update(if (muted) "Muted" else "Listening")
        }
    }
    private fun finishCall(message: String) {
        if (ended) return
        // Fixed reason strings only; helps diagnose a call that ends before the stage shows.
        android.util.Log.w("TillerRealtime", "call finished: " + message.take(120))
        ended = true; track?.setEnabled(false); peer?.close()
        status = message; VoicePresentation.end(message); stopSelf()
    }
    override fun onDestroy() {
        VoicePresentation.end(if (ended) status else "Conversation ended")
        ended = true; scope.cancel(); http.dispatcher.cancelAll()
        projectedInput?.stop(); projectedInput = null
        track?.setEnabled(false); channel?.unregisterObserver(); channel?.close(); peer?.close()
        channel?.dispose(); peer?.dispose(); track?.dispose(); source?.dispose(); factory?.dispose(); audio?.release()
        val manager = getSystemService(AudioManager::class.java)
        focus?.let { manager.abandonAudioFocusRequest(it) }
        if (ownsAudioMode && manager.mode == AudioManager.MODE_IN_COMMUNICATION) manager.mode = previousMode
        if (wake?.isHeld == true) wake?.release()
        val token = callToken; val base = launch?.base
        if (token != null && base != null) {
            val request = Request.Builder().url(base + "/api/realtime/end").post(buildJsonObject {
                put("callToken", token); put("exchanges", JsonArray(synchronized(transcript) { transcript.toList() }))
            }.toString().toRequestBody("application/json".toMediaType())).build()
            http.newBuilder().callTimeout(5, TimeUnit.SECONDS).build().newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, error: java.io.IOException) {}
                override fun onResponse(call: Call, response: Response) { response.close() }
            })
        }
        if (instance === this) instance = null
        pending = null; pairing = null; callToken = null; launch = null
        stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy()
    }
    override fun onBind(intent: Intent?) = null
    override fun onCreate() {
        super.onCreate(); AppContext.ensure(this)
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel("tiller-realtime", "Realtime voice", NotificationManager.IMPORTANCE_LOW))
    }
    private fun notification(): Notification {
        val stop = PendingIntent.getService(this, 10, Intent(this, RealtimeService::class.java).setAction("stop"), PendingIntent.FLAG_IMMUTABLE)
        val mute = PendingIntent.getService(this, 12, Intent(this, RealtimeService::class.java).setAction("mute"), PendingIntent.FLAG_IMMUTABLE)
        val open = PendingIntent.getActivity(this, 11, Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(AssistantShortcuts.SURFACE, "voice")
            .putExtra(MainActivity.EXTRA_OPEN_THREAD, launch?.thread), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, "tiller-realtime").setSmallIcon(online.luchik.helm.R.drawable.ic_stat_tiller)
            .setContentTitle("Tiller voice").setContentText(status).setOngoing(true).setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC).setContentIntent(open).addAction(0, if (muted) "Unmute" else "Mute", mute).addAction(0, "Stop voice", stop).build()
    }
    private fun update(value: String) { status = value; VoicePresentation.phase(value); getSystemService(NotificationManager::class.java).notify(7303, notification()) }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop") { finishCall("Conversation ended"); return START_NOT_STICKY }
        if (intent?.action == "mute") {
            if (launch != null && !ended) toggleMute() else stopSelf()
            return START_NOT_STICKY
        }
        if (launch != null) { pending = null; return START_NOT_STICKY }
        launch = pending; pending = null
        val config = launch ?: run { stopSelf(); return START_NOT_STICKY }
        instance = this; pairing = config.pairing; status = "Connecting…"
        VoicePresentation.begin(config.thread)
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(7303, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            else startForeground(7303, notification())
            // Answer startForegroundService before stopping, even if the screen locked
            // or the pairing changed while Android was creating the service.
            val stop = voiceSessionStopReason(config.base, pairing, Storage.get("url"), online.luchik.helm.state.Pairing.id(),
                CarHostState.active, getSystemService(KeyguardManager::class.java).isDeviceLocked)
            if (stop != null) { finishCall(stop); return START_NOT_STICKY }
            wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tiller:realtime").apply { acquire(610_000L) }
            scope.launch {
                try { withTimeout(35_000) { connect(config) } }
                catch (cancelled: CancellationException) { if (cancelled is TimeoutCancellationException) finishCall("Connection timed out. Check your network and tap Retry."); else throw cancelled }
                catch (error: VoiceConnectionException) { finishCall(error.message ?: "Voice unavailable. Tap Retry.") }
                catch (error: Exception) {
                    android.util.Log.w("TillerRealtime", "connect failed: " + error.javaClass.simpleName)
                    finishCall("Audio connection failed. Check your network, then retry or choose another model.")
                }
            }
            scope.launch {
                repeat(1200) {
                    delay(500)
                    val stop = voiceSessionStopReason(config.base, pairing, Storage.get("url"), online.luchik.helm.state.Pairing.id(),
                        config.background || CarHostState.active, getSystemService(KeyguardManager::class.java).isDeviceLocked)
                    if (stop != null) { finishCall(stop); return@launch }
                }
                finishCall("Ten-minute session limit reached")
            }
        } catch (_: Exception) { finishCall("Microphone service unavailable. Check permissions.") }
        return START_NOT_STICKY
    }
}
