package online.luchik.helm.voice

import io.ktor.client.HttpClient
import io.ktor.client.plugins.websocket.WebSockets
import io.ktor.client.plugins.websocket.webSocketSession
import io.ktor.websocket.Frame
import io.ktor.websocket.close
import io.ktor.websocket.readText
import kotlin.io.encoding.Base64
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.serialization.json.*
import online.luchik.helm.VoiceMeter
import online.luchik.helm.VoicePresentation
import online.luchik.helm.net.HelmClient
import online.luchik.helm.pcmVoiceBands
import online.luchik.helm.pcmVoiceMeter

/**
 * The bridge voice lanes: one WebSocket carrying OpenAI's realtime event
 * vocabulary, exactly as the web client speaks it. The transport is deliberately
 * Ktor's multiplatform client rather than platform sockets, so this whole file —
 * protocol, tool loop, captions, meters — compiles and is tested on any host.
 * Only [VoiceAudio] is platform code.
 */
interface VoiceSocket {
    suspend fun send(text: String)
    /** Inbound text frames, in order, until the socket closes. */
    fun incoming(): Flow<String>
    suspend fun close()
}

fun interface VoiceSocketFactory {
    suspend fun open(url: String): VoiceSocket
}

/**
 * Its own client on purpose: the shared `HelmClient` is constructed in eight
 * places across the platforms and none of them install the WebSockets plugin,
 * which one socket does not justify editing.
 */
class KtorVoiceSocketFactory : VoiceSocketFactory, AutoCloseable {
    private var owned: HttpClient? = null
    private val http: HttpClient
        get() = owned ?: HttpClient { install(WebSockets) }.also { owned = it }
    override suspend fun open(url: String): VoiceSocket {
        val session = http.webSocketSession(url)
        return object : VoiceSocket {
            override suspend fun send(text: String) { session.send(Frame.Text(text)) }
            override fun incoming(): Flow<String> = flow {
                for (frame in session.incoming) if (frame is Frame.Text) emit(frame.readText())
            }
            override suspend fun close() { session.close() }
        }
    }
    /** A call that has ended must not leave its client behind. */
    override fun close() { owned?.close(); owned = null }
}

/**
 * One voice call over a socket lane. Mirrors the web client and the Android
 * service: the session is declared server-side (never send `session.update`),
 * the workspace assistant is called back over HTTP by `call_id`, and the audio
 * rates come from `session.created` rather than a constant.
 *
 * A call owns a scope, and everything it starts is a child of it — the reader,
 * the meter, the capture consumer, tool requests, narration and receipts. One
 * teardown ends all of them, so a finished call cannot write through the next
 * call's socket.
 */
class VoiceSocketSession(
    private val client: HelmClient,
    private val audio: VoiceAudio,
    private val sockets: VoiceSocketFactory = KtorVoiceSocketFactory(),
    private val now: () -> Long = ::wallClockMs,
    private val ownsPresentation: () -> Boolean = { true },
    private val connectionTimeoutMs: Long = 15_000,
) {
    private var socket: VoiceSocket? = null
    private var callJob: Job? = null
    private var receipts: Channel<JsonObject>? = null
    /** Bumped by barge-in and by new speech: a stale tool result must not speak over it. */
    private var turn = 0
    private var callToken: String? = null
    private var inputRate = 16_000
    private var outputRate = 24_000
    private var muted = false
    private var stopped = true
    private var started = false
    private var audioStarted = false
    private var sessionDeadline: Job? = null
    private var transcriptSequence = 0L
    private val ending = Mutex()
    private val executed = mutableSetOf<String>()
    private val exchanges = mutableListOf<JsonObject>()
    private var lastInput = 0f
    private var lastOutput = 0f
    private var inputUntil = 0L
    private var outputUntil = 0L
    private var outputBands: Triple<Float, Float, Float> = Triple(0f, 0f, 0f)
    private var inputBands: Triple<Float, Float, Float> = Triple(0f, 0f, 0f)

    suspend fun start(ticket: String, model: String, language: String, threadId: String?, scope: CoroutineScope) {
        check(!started) { "A voice session can only be started once." }
        started = true
        stopped = false
        turn = 0
        val job = SupervisorJob(scope.coroutineContext[Job])
        callJob = job
        val call = CoroutineScope(scope.coroutineContext + job)
        audio.onFailure { reason -> call.launch { finish(reason) } }
        VoicePresentation.begin(threadId)
        // Receipts go to their own worker: awaiting one inline would stall audio,
        // barge-in and tool events behind a slow HTTP call.
        val queue = Channel<JsonObject>(400)
        receipts = queue
        call.launch {
            for (entry in queue) {
                val token = callToken ?: continue
                runCatching {
                    client.voiceTranscript(
                        token, entry.str("id")!!, entry.str("role")!!, entry.str("text")!!)
                }
            }
        }
        // Even cancellation during the handshake must release the native audio,
        // owned HTTP client and the server-side call. This child starts before
        // any suspension and outlives neither the caller nor the call.
        call.launch(start = CoroutineStart.UNDISPATCHED) {
            try { awaitCancellation() } finally { teardown(null) }
        }
        val opened = try {
            withContext(call.coroutineContext) {
                withTimeout(connectionTimeoutMs) {
                    sockets.open(client.voiceSocketUrl(ticket, model, language)).also { socket = it }
                }
            }
        } catch (failure: Throwable) {
            teardown("Voice could not connect. Try again.")
            throw failure
        }
        sessionDeadline = call.launch {
            delay(connectionTimeoutMs)
            finish("Voice connection timed out. Try again.")
        }
        call.launch {
            try {
                opened.incoming().collect { text -> handle(text, call) }
                // The vendor ended the stream without raising: that is still an end.
                if (!stopped) finish("Voice connection ended.")
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (!stopped) finish("Voice connection lost. Try again.")
            } finally {
                teardown(null)
            }
        }
    }

    private suspend fun handle(text: String, call: CoroutineScope) {
        if (stopped || !ownsPresentation()) return
        val event = runCatching { Json.parseToJsonElement(text).jsonObject }.getOrNull() ?: return
        when (event["type"]?.jsonPrimitive?.contentOrNull) {
            "error" -> {
                finish("Voice service could not complete this call. Try again or choose a model in Settings.")
                return
            }
            "session.created" -> try {
                onSessionCreated(event, call)
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                finish("Voice audio could not start. Check microphone access and try again.")
                return
            }
            "response.output_audio.delta" -> event["delta"]?.jsonPrimitive?.contentOrNull?.let { delta ->
                val pcm = runCatching { Base64.decode(delta) }.getOrNull() ?: return@let
                audio.play(pcm)
                lastOutput = pcmVoiceMeter(pcm).first
                outputBands = pcmVoiceBands(pcm, outputRate)
                outputUntil = maxOf(now(), outputUntil) + pcm.size * 1_000L / (2L * outputRate)
            }
            // Barge-in: the vendors stop speaking on their own VAD, and no
            // adapter implements output_audio_buffer.clear, so the locally
            // scheduled audio has to be dropped here.
            "input_audio_buffer.speech_started" -> {
                turn++
                audio.clearPlayout()
                clearOutputMeter()
                VoicePresentation.interrupted(now())
            }
            "conversation.item.input_audio_transcription.done", "conversation.item.input_audio_transcription.completed" ->
                event.text()?.takeIf { it.isNotBlank() }?.let { file("user", it) }
            "response.output_audio_transcript.done", "response.audio_transcript.done" ->
                event.text()?.takeIf { it.isNotBlank() }?.let { file("assistant", it) }
            "response.function_call_arguments.done" -> onToolCall(event, call)
        }
        VoicePresentation.event(event)
    }

    private suspend fun onSessionCreated(event: JsonObject, call: CoroutineScope) {
        if (audioStarted) return
        val session = event["session"]?.jsonObject ?: return
        sessionDeadline?.cancel(); sessionDeadline = null
        callToken = session["callToken"]?.jsonPrimitive?.contentOrNull
        check(!callToken.isNullOrBlank()) { "Voice session did not provide a call token." }
        audioStarted = true
        inputRate = parseRate(session.audioRate("input"), inputRate)
        outputRate = parseRate(session.audioRate("output"), outputRate)
        audio.startPlayout(outputRate)
        call.coroutineContext.ensureActive()
        // The capture callback is not a coroutine, so chunks go through a channel
        // rather than blocking the audio thread or spawning a job per chunk.
        val capture = Channel<ByteArray>(capacity = 32)
        audio.startCapture(inputRate) { pcm -> capture.trySend(pcm) }
        call.coroutineContext.ensureActive()
        call.launch { try { for (pcm in capture) if (!muted) queue(pcm) } finally { capture.close() } }
        call.launch {
            while (isActive) {
                publishMeter()
                delay(50)
            }
        }
    }

    /** The workspace assistant round trip: the client owns this loop, as on every other client. */
    private suspend fun onToolCall(event: JsonObject, call: CoroutineScope) {
        val callId = event["call_id"]?.jsonPrimitive?.contentOrNull ?: return
        val token = callToken ?: return
        if (event["name"]?.jsonPrimitive?.contentOrNull != "workspace_assistant") return
        if (callId in executed || executed.size >= 50) return
        val argument = event["arguments"]?.jsonPrimitive?.contentOrNull ?: "{}"
        val text = runCatching {
            Json.parseToJsonElement(argument).jsonObject["text"]?.jsonPrimitive?.contentOrNull
        }.getOrNull() ?: return
        executed += callId
        val asked = turn
        VoicePresentation.working(+1)
        call.launch {
            val narration = launch { narrate(token, callId, asked) }
            val output = try {
                client.voiceTurn(token, callId, text)
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                "Workspace request could not complete here. Check the conversation before retrying."
            } finally {
                narration.cancel()
                if (!stopped && ownsPresentation()) VoicePresentation.working(-1)
            }
            send(buildJsonObject {
                put("type", "conversation.item.create")
                put("item", buildJsonObject {
                    put("type", "function_call_output"); put("call_id", callId); put("output", output)
                })
            })
            // Speak the result, but never over a newer turn.
            if (turn == asked) send(sendResponseCreate())
        }
    }

    private fun sendResponseCreate(instructions: String? = null) = buildJsonObject {
        put("type", "response.create")
        put("response", buildJsonObject {
            put("tool_choice", "none")
            instructions?.let { put("instructions", it) }
        })
    }

    /** A long run narrates itself from the agent's own commentary, as on the other clients. */
    private suspend fun CoroutineScope.narrate(token: String, callId: String, asked: Int) {
        val spoken = mutableSetOf<String>()
        while (isActive) {
            delay(6_000)
            if (turn != asked) return
            val body = runCatching { client.voiceProgress(token, callId) }.getOrNull() ?: continue
            if (body["done"]?.jsonPrimitive?.booleanOrNull == true) return
            val note = body["progress"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull }
                ?.lastOrNull { it !in spoken } ?: continue
            spoken += note
            if (stopped || !ownsPresentation()) return
            VoicePresentation.progress(note)
            send(sendResponseCreate(
                "The workspace assistant reports progress: \"" + note.take(600).replace('"', '\'') +
                    "\". Tell the user in one short spoken sentence, in their language."))
        }
    }

    private suspend fun queue(pcm: ByteArray) {
        lastInput = pcmVoiceMeter(pcm).first
        inputBands = pcmVoiceBands(pcm, inputRate)
        inputUntil = now() + pcm.size * 1_000L / (2L * inputRate)
        send(buildJsonObject {
            put("type", "input_audio_buffer.append"); put("audio", JsonPrimitive(Base64.encode(pcm)))
        })
    }

    private suspend fun send(event: JsonObject) {
        if (stopped) return
        try {
            socket?.send(event.toString())
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            finish("Voice connection lost. Try again.")
        }
    }

    /**
     * Keep the thread's spoken parts: they are not in the agent's own history.
     * Recorded locally at once, written out of band so a slow receipt endpoint
     * cannot stall the conversation.
     */
    private fun file(role: String, text: String) {
        if (callToken == null) return
        val id = "voice-" + (++transcriptSequence)
        val clipped = text.take(8000)
        if (exchanges.size == 400) exchanges.removeAt(0)
        exchanges += buildJsonObject { put("id", id); put("role", role); put("text", clipped) }
        receipts?.trySend(buildJsonObject { put("id", id); put("role", role); put("text", clipped) })
    }

    fun toggleMute() {
        if (stopped) return
        muted = !muted
        if (muted) {
            lastInput = 0f
            inputBands = Triple(0f, 0f, 0f)
        }
        VoicePresentation.mute(muted)
        publishMeter()
    }

    fun interrupt() {
        if (stopped) return
        turn++
        VoicePresentation.interrupted(now())
        audio.clearPlayout()
        clearOutputMeter()
        val job = callJob?.takeIf { it.isActive } ?: return
        CoroutineScope(job).launch {
            // Gemini ignores response.cancel (its own VAD drives barge-in), so
            // this is best-effort on the lanes that honour it.
            send(buildJsonObject { put("type", "response.cancel") })
            send(buildJsonObject { put("type", "output_audio_buffer.clear") })
        }
    }

    private fun clearOutputMeter() {
        lastOutput = 0f
        outputUntil = 0L
        outputBands = Triple(0f, 0f, 0f)
        publishMeter()
    }

    private fun publishMeter() {
        if (stopped || !ownsPresentation()) return
        // Capture can stop producing frames, and output has no trailing silent
        // frame. Expire the last sample after its audio duration plus a small
        // transport gap; otherwise the UI shows speech forever after one chunk.
        val time = now()
        if (muted || time > inputUntil + 150) {
            lastInput = 0f
            inputBands = Triple(0f, 0f, 0f)
        }
        if (time > outputUntil + 150) {
            lastOutput = 0f
            outputBands = Triple(0f, 0f, 0f)
        }
        VoicePresentation.meter.value = VoiceMeter(
            input = lastInput, output = lastOutput,
            inputLow = inputBands.first, inputMid = inputBands.second, inputHigh = inputBands.third,
            low = outputBands.first, mid = outputBands.second, high = outputBands.third,
            brightness = outputBands.third)
    }

    /** Hand the call's spoken parts back to the thread, then drop everything. */
    suspend fun end() {
        teardown(null)
    }

    private suspend fun finish(message: String) {
        teardown(message)
    }

    /** One idempotent exit: every path out of a call lands here. */
    private suspend fun teardown(message: String?) = withContext(NonCancellable) {
        if (!ending.tryLock()) return@withContext
        try {
            if (stopped) return@withContext
            stopped = true
            val token = callToken
            val history = JsonArray(exchanges.toList())
            val closing = socket
            socket = null
            receipts?.close(); receipts = null
            sessionDeadline?.cancel(); sessionDeadline = null
            runCatching { audio.stop() }
            // Update before any network suspension: an old call's slow receipt
            // must never clear a newer call's presentation.
            if (ownsPresentation()) {
                if (message == null) VoicePresentation.clear() else VoicePresentation.end(message)
            }
            callJob?.cancel(); callJob = null
            runCatching { withTimeoutOrNull(1_000) { closing?.close() } }
            runCatching { (sockets as? AutoCloseable)?.close() }
            if (token != null) runCatching {
                withTimeoutOrNull(5_000) { client.voiceEnd(token, history) }
            }
            callToken = null
            exchanges.clear()
            executed.clear()
        } finally {
            ending.unlock()
        }
    }
}

private fun JsonObject.audioRate(which: String): String? =
    (this["audio"] as? JsonObject)?.get(which)?.jsonPrimitive?.contentOrNull

/** The bridge sends transcript text under `delta` even on the `.done` event. */
private fun JsonObject.text(): String? =
    this["transcript"]?.jsonPrimitive?.contentOrNull ?: this["delta"]?.jsonPrimitive?.contentOrNull

private fun JsonObject.str(key: String): String? = this[key]?.jsonPrimitive?.contentOrNull

private fun parseRate(declared: String?, fallback: Int): Int =
    declared?.let { Regex("pcm16/(\\d+)").find(it)?.groupValues?.get(1)?.toIntOrNull() } ?: fallback

internal expect fun wallClockMs(): Long
