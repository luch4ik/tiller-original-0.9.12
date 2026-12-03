package online.luchik.helm.voice

import io.ktor.util.encodeBase64
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.jsonArray
import online.luchik.helm.VoicePresentation
import online.luchik.helm.state.LoopbackHelm

private class FakeSocket : VoiceSocket {
    @Volatile var closed = false
    // A channel, not a SharedFlow: a frame pushed before the driver attaches its
    // collector must still arrive, or the test races the very thing it checks.
    private val frames = Channel<String>(Channel.UNLIMITED)
    private val sentFrames = mutableListOf<String>()
    override suspend fun send(text: String) { synchronized(sentFrames) { sentFrames += text } }
    override fun incoming(): Flow<String> = frames.receiveAsFlow()
    override suspend fun close() { closed = true; frames.close() }
    fun disconnect() { frames.close() }
    suspend fun push(json: String) { frames.send(json) }
    fun sent(): List<String> = synchronized(sentFrames) { sentFrames.toList() }
    fun sentTypes(): List<String> = sent().mapNotNull {
        runCatching { Json.parseToJsonElement(it).jsonObject["type"]?.jsonPrimitive?.content }.getOrNull()
    }
}

private class RecordingAudio : VoiceAudio {
    var starts = 0
    var failStart = false
    var failStop = false
    @Volatile var captureRate = 0
    var playoutRate = 0
    var cleared = 0
    var stopped = false
    val played = mutableListOf<ByteArray>()
    private var sink: ((ByteArray) -> Unit)? = null
    override suspend fun startCapture(rateHz: Int, onPcm: (ByteArray) -> Unit) {
        starts++
        if (failStart) error("microphone denied")
        // Publish readiness only after the callback can accept the first frame.
        sink = onPcm; captureRate = rateHz
    }
    override suspend fun startPlayout(rateHz: Int) { playoutRate = rateHz }
    override fun play(pcm: ByteArray) { played += pcm }
    override fun clearPlayout() { cleared++ }
    override fun stop() { stopped = true; if (failStop) error("audio stop failed") }
    fun speak(pcm: ByteArray) { sink?.invoke(pcm) }
}

/** Poll until the driver's coroutines have caught up; avoids sleep-based flakiness. */
private suspend fun awaitUntil(what: String, condition: () -> Boolean) {
    withTimeout(5_000) {
        while (!condition()) kotlinx.coroutines.yield()
    }
}

class VoiceSocketSessionTest {
    private val hello = """{"type":"session.created","session":{"audio":{"input":"pcm16/16000","output":"pcm16/24000"},"callToken":"tok"}}"""

    @Test fun `meters become quiet when audio stops arriving`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        val clock = java.util.concurrent.atomic.AtomicLong(1_000)
        val pcm = ByteArray(960) { if (it % 2 == 0) 0 else 64 }
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val call = VoiceSocketSession(helm.client, audio, { socket }, now = clock::get)
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello)
                awaitUntil("capture") { audio.captureRate > 0 }
                audio.speak(pcm)
                socket.push("""{"type":"response.output_audio.delta","delta":"${pcm.encodeBase64()}"}""")
                awaitUntil("both meters") {
                    VoicePresentation.meter.value.let { it.input > 0 && it.output > 0 }
                }
                clock.addAndGet(1_000)
                awaitUntil("quiet meters") {
                    VoicePresentation.meter.value.let { it.input == 0f && it.output == 0f }
                }
                call.end()
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `mute and barge-in immediately clear the corresponding meters`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        val pcm = ByteArray(960) { if (it % 2 == 0) 0 else 64 }
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello)
                awaitUntil("capture") { audio.captureRate > 0 }
                audio.speak(pcm)
                socket.push("""{"type":"response.output_audio.delta","delta":"${pcm.encodeBase64()}"}""")
                awaitUntil("both meters") {
                    VoicePresentation.meter.value.let { it.input > 0 && it.output > 0 }
                }
                call.toggleMute()
                assertEquals(0f, VoicePresentation.meter.value.input)
                assertTrue(VoicePresentation.meter.value.output > 0)
                socket.push("""{"type":"input_audio_buffer.speech_started"}""")
                awaitUntil("barge-in") { VoicePresentation.meter.value.output == 0f }
                assertTrue(audio.cleared > 0)
                call.end()
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `an unresponsive handshake times out and closes the factory`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val audio = RecordingAudio()
        var closed = false
        val factory = object : VoiceSocketFactory, AutoCloseable {
            override suspend fun open(url: String): VoiceSocket = awaitCancellation()
            override fun close() { closed = true }
        }
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val call = VoiceSocketSession(helm.client, audio, factory, connectionTimeoutMs = 100)
                assertFailsWith<kotlinx.coroutines.TimeoutCancellationException> {
                    call.start("ticket", "model", "en", null, scope)
                }
                assertTrue(closed)
                assertTrue(audio.stopped)
                assertFalse(VoicePresentation.state.value.active)
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `an open socket without a session hello also times out`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val call = VoiceSocketSession(helm.client, audio, { socket }, connectionTimeoutMs = 100)
                call.start("ticket", "model", "en", null, scope)
                awaitUntil("timeout cleanup") { socket.closed }
                assertTrue(audio.stopped)
                assertFalse(VoicePresentation.state.value.active)
                assertTrue(VoicePresentation.state.value.phase.contains("timed out"))
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `a vendor error ends the call without exposing upstream details`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        val ended = CompletableDeferred<Unit>()
        try {
            LoopbackHelm { path, _, _ ->
                if (path == "/api/realtime/end") ended.complete(Unit)
                200 to "{}"
            }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello)
                socket.push("""{"type":"error","error":{"message":"private upstream credential diagnostic"}}""")
                withTimeout(5_000) { ended.await() }
                assertTrue(socket.closed)
                assertFalse(VoicePresentation.state.value.active)
                assertFalse(VoicePresentation.state.value.phase.contains("private upstream"))
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `muted microphone frames are dropped before transport`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello)
                awaitUntil("capture") { audio.captureRate > 0 }
                call.toggleMute()
                audio.speak(byteArrayOf(1, 2))
                kotlinx.coroutines.delay(100)
                assertFalse(socket.sentTypes().contains("input_audio_buffer.append"))
                call.toggleMute()
                audio.speak(byteArrayOf(3, 4))
                awaitUntil("unmuted capture") { socket.sentTypes().contains("input_audio_buffer.append") }
                call.end()
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `failed handshake releases factory and presentation`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        var closed = false
        val factory = object : VoiceSocketFactory, AutoCloseable {
            override suspend fun open(url: String): VoiceSocket = error("offline")
            override fun close() { closed = true }
        }
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val audio = RecordingAudio()
                val call = VoiceSocketSession(helm.client, audio, factory)
                assertFailsWith<IllegalStateException> { call.start("ticket", "model", "en", null, scope) }
                assertTrue(closed)
                assertTrue(audio.stopped)
                assertFalse(VoicePresentation.state.value.active)
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `cancelling the owner during handshake closes owned resources`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val opening = CompletableDeferred<Unit>()
        val closed = CompletableDeferred<Unit>()
        val factory = object : VoiceSocketFactory, AutoCloseable {
            override suspend fun open(url: String): VoiceSocket { opening.complete(Unit); awaitCancellation() }
            override fun close() { closed.complete(Unit) }
        }
        LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
            val audio = RecordingAudio()
            val call = VoiceSocketSession(helm.client, audio, factory)
            val start = scope.launch { call.start("ticket", "model", "en", null, scope) }
            withTimeout(5_000) { opening.await() }
            scope.cancel()
            withTimeout(5_000) { start.join(); closed.await() }
            assertTrue(audio.stopped)
            assertFalse(VoicePresentation.state.value.active)
        }
    }

    @Test fun `disconnect files final transcript and cleans up even if audio stop throws`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio().apply { failStop = true }
        val ended = CompletableDeferred<String>()
        try {
            LoopbackHelm { path, _, body ->
                if (path == "/api/realtime/end") ended.complete(body.toString())
                // Incremental receipt failed; finalization is its recovery path.
                (if (path == "/api/realtime/transcript") 503 else 200) to "{}"
            }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello)
                socket.push("""{"type":"conversation.item.input_audio_transcription.done","delta":"keep this"}""")
                socket.disconnect()
                val body = withTimeout(5_000) { ended.await() }
                assertTrue(body.contains("keep this"))
                assertTrue(audio.stopped)
                assertTrue(socket.closed)
                assertFalse(VoicePresentation.state.value.active)
                call.end()
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `cancelling an active call stops capture and finalizes the call`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        val ended = CompletableDeferred<Unit>()
        LoopbackHelm { path, _, _ ->
            if (path == "/api/realtime/end") ended.complete(Unit)
            200 to "{}"
        }.use { helm ->
            val call = session(helm, socket, audio, scope)
            call.start("ticket", "model", "en", null, scope)
            socket.push(hello)
            awaitUntil("capture") { audio.captureRate > 0 }
            scope.cancel()
            withTimeout(5_000) { ended.await() }
            assertTrue(audio.stopped)
            assertTrue(socket.closed)
        }
    }

    @Test fun `duplicate hello does not install microphone twice`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello); socket.push(hello)
                socket.push("""{"type":"input_audio_buffer.speech_started"}""")
                awaitUntil("read duplicate") { audio.cleared > 0 }
                assertEquals(1, audio.starts)
                call.end()
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `audio startup failure closes socket and server call`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio().apply { failStart = true }
        val ended = CompletableDeferred<Unit>()
        try {
            LoopbackHelm { path, _, _ ->
                if (path == "/api/realtime/end") ended.complete(Unit)
                200 to "{}"
            }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello)
                withTimeout(5_000) { ended.await() }
                assertTrue(audio.stopped)
                assertTrue(socket.closed)
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `transcript IDs stay unique past retention limit`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        val ended = CompletableDeferred<String>()
        try {
            LoopbackHelm { path, _, body ->
                if (path == "/api/realtime/end") ended.complete(body.toString())
                200 to "{}"
            }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello)
                repeat(402) { socket.push("""{"type":"response.output_audio_transcript.done","delta":"line $it"}""") }
                socket.disconnect()
                val entries = Json.parseToJsonElement(withTimeout(5_000) { ended.await() }).jsonObject["exchanges"]!!.jsonArray
                assertEquals(400, entries.size)
                assertEquals(400, entries.map { it.jsonObject["id"] }.toSet().size)
                assertEquals("voice-402", entries.last().jsonObject["id"]!!.jsonPrimitive.content)
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test fun `old receipt completion cannot clear a replacement call`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val socket = FakeSocket(); val audio = RecordingAudio()
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        var owns = true
        try {
            LoopbackHelm { path, _, _ ->
                if (path == "/api/realtime/end") { entered.countDown(); release.await(4, java.util.concurrent.TimeUnit.SECONDS) }
                200 to "{}"
            }.use { helm ->
                val call = VoiceSocketSession(helm.client, audio, { socket }, ownsPresentation = { owns })
                call.start("ticket", "model", "en", null, scope)
                socket.push(hello)
                awaitUntil("capture") { audio.captureRate > 0 }
                val closing = launch(Dispatchers.Default) { call.end() }
                awaitUntil("receipt in flight") { entered.count == 0L }
                owns = false
                VoicePresentation.begin("replacement")
                release.countDown(); closing.join()
                assertTrue(VoicePresentation.state.value.active)
                assertEquals("replacement", VoicePresentation.state.value.thread)
            }
        } finally { release.countDown(); scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @AfterTest fun tidy() = VoicePresentation.clear()

    private fun session(helm: LoopbackHelm, socket: FakeSocket, audio: RecordingAudio, scope: CoroutineScope) =
        VoiceSocketSession(helm.client, audio, { socket }, now = { 1_000L }).also { it }

    @Test
    fun `the lane's own rates and token are adopted, and audio is played at its rate`() = runBlocking {
        val socket = FakeSocket(); val audio = RecordingAudio()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket-1", "gemini-3.8-live", "en", "hermes-1", scope)
                // A lane declares its own rates; assuming 24 kHz plays a 16 kHz lane wrong.
                socket.push("""{"type":"session.created","session":{"audio":{"input":"pcm16/16000","output":"pcm16/16000"},"callToken":"tok-1"}}""")
                awaitUntil("capture starts") { audio.captureRate == 16_000 }
                assertEquals(16_000, audio.captureRate, "capture must follow the lane's declared input rate")
                assertEquals(16_000, audio.playoutRate, "ElevenLabs plays at 16 kHz, not 24")

                socket.push("""{"type":"response.output_audio.delta","delta":"${byteArrayOf(1, 2, 3, 4).encodeBase64()}"}""")
                awaitUntil("playout") { audio.played.isNotEmpty() }
                assertEquals(4, audio.played.first().size)
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test
    fun `a workspace tool call is answered back over the same socket`() = runBlocking {
        val socket = FakeSocket(); val audio = RecordingAudio()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val hit = mutableListOf<String>()
        try {
            LoopbackHelm { path, _, _ ->
                hit += path
                when (path) {
                    "/api/realtime/workspace-turn" -> 200 to """{"output":"done: lights on"}"""
                    "/api/realtime/end" -> 200 to """{"ended":true}"""
                    else -> 200 to "{}"
                }
            }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket-1", "gemini-3.8-live", "en", "hermes-1", scope)
                socket.push("""{"type":"session.created","session":{"audio":{"input":"pcm16/16000","output":"pcm16/24000"},"callToken":"tok-1"}}""")
                awaitUntil("session") { audio.playoutRate == 24_000 }
                socket.push("""{"type":"response.function_call_arguments.done","call_id":"c1","name":"workspace_assistant","arguments":"{\"text\":\"turn on the lights\"}"}""")

                awaitUntil("turn posted") { hit.contains("/api/realtime/workspace-turn") }
                awaitUntil("result returned") {
                    socket.sentTypes().containsAll(listOf("conversation.item.create", "response.create"))
                }
                val created = socket.sent().first { it.contains("function_call_output") }
                assertTrue(created.contains("done: lights on"), "the tool result must carry the agent's answer")
                assertTrue(socket.sentTypes().contains("response.create"), "the model must be asked to speak it")
                // The client owns the loop, so it must never try to redefine the session.
                assertTrue(socket.sentTypes().none { it == "session.update" })
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test
    fun `a tool call is answered once even if the bridge repeats it`() = runBlocking {
        val socket = FakeSocket(); val audio = RecordingAudio()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        var turns = 0
        try {
            LoopbackHelm { path, _, _ ->
                if (path == "/api/realtime/workspace-turn") turns++
                200 to """{"output":"ok"}"""
            }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket-1", "qwen3.8-omni-flash-realtime", "en", null, scope)
                socket.push("""{"type":"session.created","session":{"audio":{"input":"pcm16/16000","output":"pcm16/24000"},"callToken":"tok"}}""")
                awaitUntil("session") { audio.playoutRate == 24_000 }
                val call_frame = """{"type":"response.function_call_arguments.done","call_id":"same","name":"workspace_assistant","arguments":"{\"text\":\"hi\"}"}"""
                socket.push(call_frame); socket.push(call_frame)
                awaitUntil("answered") { socket.sentTypes().contains("conversation.item.create") }
                kotlinx.coroutines.delay(150)
                assertEquals(1, turns, "a repeated call_id must not run the workspace twice")
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test
    fun `barge-in drops the audio already scheduled`() = runBlocking {
        val socket = FakeSocket(); val audio = RecordingAudio()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            LoopbackHelm { _, _, _ -> 200 to "{}" }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket-1", "gemini-3.8-live", "en", null, scope)
                socket.push("""{"type":"session.created","session":{"audio":{"input":"pcm16/16000","output":"pcm16/24000"},"callToken":"tok"}}""")
                awaitUntil("session") { audio.playoutRate == 24_000 }
                socket.push("""{"type":"input_audio_buffer.speech_started"}""")
                awaitUntil("cleared") { audio.cleared > 0 }
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }

    @Test
    fun `ending the call hands the spoken parts back to the thread`() = runBlocking {
        val socket = FakeSocket(); val audio = RecordingAudio()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val paths = mutableListOf<String>()
        try {
            LoopbackHelm { path, _, _ -> paths += path; 200 to """{"ended":true}""" }.use { helm ->
                val call = session(helm, socket, audio, scope)
                call.start("ticket-1", "gemini-3.8-live", "en", null, scope)
                socket.push("""{"type":"session.created","session":{"audio":{"input":"pcm16/16000","output":"pcm16/24000"},"callToken":"tok"}}""")
                awaitUntil("session") { audio.playoutRate == 24_000 }
                socket.push("""{"type":"conversation.item.input_audio_transcription.done","transcript":"turn it off"}""")
                awaitUntil("filed") { paths.contains("/api/realtime/transcript") }
                call.end()
                assertTrue(audio.stopped)
                assertTrue(paths.contains("/api/realtime/end"), "the call must be closed server-side too")
            }
        } finally { scope.coroutineContext[Job]!!.cancelAndJoin() }
    }
}
