package online.luchik.helm

import kotlin.test.*
import kotlinx.serialization.json.*

class RealtimeVoiceTest {
    @Test fun bridgeDoneCaptionsUseDelta() {
        val state = reduceVoiceEvent(VoiceSnapshot(), event("response.output_audio_transcript.done", "Hello"))
        assertEquals("Hello", state.captions.single().text)
        assertTrue(state.captions.single().complete)
    }
    @Test fun voicePickerFiltersUnsupportedTransports() {
        val catalogue = Json.parseToJsonElement("""{"models":["rtc","socket","legacy"],"modelDetails":[{"id":"rtc","transport":"webrtc"},{"id":"socket","transport":"websocket"}]}""").jsonObject
        assertEquals(listOf("socket"), supportedVoiceModels(catalogue, setOf("websocket")))
        assertEquals(listOf("rtc", "legacy"), supportedVoiceModels(catalogue, setOf("webrtc")))
        assertTrue(supportedVoiceModels(catalogue, emptySet()).isEmpty())
    }
    @Test fun voiceSelectionOnlyReplacesASavedModelThatFailed() {
        val catalogue = Json.parseToJsonElement("""{"models":["first","chosen"],"modelDetails":[{"id":"chosen","health":{"status":"failed"}}]}""").jsonObject
        // A failed saved lane is skipped for one that works, as on the web client.
        assertEquals("first", selectedVoiceModel(catalogue, setOf("webrtc"), "chosen"))
        assertNull(selectedVoiceModel(catalogue, setOf("webrtc"), "removed"))
        assertNull(selectedVoiceModel(catalogue, setOf("websocket"), "chosen"))
        assertEquals("first", selectedVoiceModel(catalogue, setOf("webrtc"), null))
        // An untested saved pick is still the user's pick.
        val healthy = Json.parseToJsonElement("""{"models":["first","chosen"],"modelDetails":[{"id":"chosen","health":{"status":"untested"}}]}""").jsonObject
        assertEquals("chosen", selectedVoiceModel(healthy, setOf("webrtc"), "chosen"))
    }
    @Test fun everyLaneFailedKeepsTheSavedPick() {
        val catalogue = Json.parseToJsonElement("""{"models":["dead","also"],"modelDetails":[{"id":"dead","transport":"webrtc","health":{"status":"failed"}},{"id":"also","transport":"websocket","health":{"status":"failed"}}]}""").jsonObject
        assertEquals("dead", selectedVoiceModel(catalogue, setOf("webrtc", "websocket"), "dead"))
        assertEquals("dead", selectedVoiceModel(catalogue, setOf("webrtc", "websocket"), null))
    }
    @Test fun generationAndPlayoutAreSeparate() {
        var state = reduceVoiceEvent(VoiceSnapshot(active = true), buildJsonObject { put("type", "output_audio_buffer.started") })
        state = reduceVoiceEvent(state, buildJsonObject { put("type", "response.done") })
        assertEquals("Speaking", state.phase)
        state = reduceVoiceEvent(state, buildJsonObject { put("type", "output_audio_buffer.stopped") })
        assertEquals("Listening", state.phase)
    }
    @Test fun interruptionRejectsLateCaptionFinal() {
        var state = reduceVoiceEvent(VoiceSnapshot(), event("response.audio_transcript.delta", "Hello"))
        state = reduceVoiceEvent(state, buildJsonObject { put("type", "input_audio_buffer.speech_started") })
        assertTrue(state.captions.single().interrupted)
        state = reduceVoiceEvent(state, event("response.audio_transcript.done", "Hello unheard remainder", "transcript"))
        assertEquals("Hello", state.captions.single().text)
    }
    private fun event(type: String, text: String, key: String = "delta") = buildJsonObject {
        put("type", type); put("item_id", "one"); put(key, text)
    }
    @Test fun captionsMergeAndFinalizeRtl() {
        var state = reduceVoiceEvent(VoiceSnapshot(), event("conversation.item.input_audio_transcription.delta", "של"))
        state = reduceVoiceEvent(state, event("conversation.item.input_audio_transcription.delta", "ום"))
        assertEquals("שלום", state.captions.single().text)
        state = reduceVoiceEvent(state, event("conversation.item.input_audio_transcription.completed", "שלום עולם", "transcript"))
        assertEquals(state, reduceVoiceEvent(state, event("conversation.item.input_audio_transcription.delta", "late")))
        state = reduceVoiceEvent(state, event("response.output_audio_transcript.delta", "Hello"))
        assertEquals(2, state.captions.size)
        assertEquals("Tiller", state.captions.last().speaker)
    }
    @Test fun meterUsesPcmNotSyntheticState() {
        assertEquals(0f to 0f, pcmVoiceMeter(ByteArray(640)))
        val low = ByteArray(640) { if (it % 2 == 0) 0 else 8 }
        val high = ByteArray(640) { if (it % 2 == 0) 0 else 32 }
        assertTrue(pcmVoiceMeter(high).first > pcmVoiceMeter(low).first)
        assertEquals(0f, pcmVoiceMeter(low).second)
    }
    @Test fun endReleasesMeterAndClearDropsTranscript() {
        VoicePresentation.begin("hermes-test")
        VoicePresentation.event(event("response.output_audio_transcript.delta", "private"))
        VoicePresentation.end("Ended")
        assertFalse(VoicePresentation.state.value.active)
        assertEquals(VoiceMeter(), VoicePresentation.meter.value)
        VoicePresentation.clear()
        assertTrue(VoicePresentation.state.value.captions.isEmpty())
    }
}
